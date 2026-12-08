// Local login-automation daemon. One Chrome profile per *program* (bug-bounty target), reused
// across calls — never a fresh profile per call. The first /login for a program creates
// profiles/<program>/ and launches a real, visible Chrome window there with the extension loaded
// via --load-extension; every later call for that same program reuses the same profile dir and,
// if it's still running, the same window. Cookies/trust/CAPTCHA history for a program accumulate
// in its one profile instead of starting cold every time.
//
// The window is left open on every outcome (including success) so a human can take over for a
// CAPTCHA, then the caller can resume or export via the same program id.
//
// This is a local, single-operator tool: it binds to 127.0.0.1 only, has no auth of its own, and
// launching Chrome with a visible window + spawning child processes is inherent to what it does.
// Do not expose this port beyond localhost. Single static binary — no runtime deps on the target
// machine. Cross-compile for Windows from anywhere with:
//
//	GOOS=windows GOARCH=amd64 go build -o daemon.exe .
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math/rand"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const extensionID = "afjndenlifdggcgijceoknpabgaidcif"

var (
	port         = envInt("BRIDGE_PORT", 8765)
	extDistPath  = resolveExtDistPath()
	profilesDir  = resolvePath(os.Getenv("PROFILES_DIR"), filepath.Join(exeDir(), "profiles"))
	jobTimeout   = 90 * time.Second
	pairTimeout  = 45 * time.Second
)

func envInt(key string, def int) int {
	if v := os.Getenv(key); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

func exeDir() string {
	exe, err := os.Executable()
	if err != nil {
		wd, _ := os.Getwd()
		return wd
	}
	return filepath.Dir(exe)
}

func resolvePath(override, def string) string {
	if override != "" {
		return override
	}
	return def
}

func resolveExtDistPath() string {
	if v := os.Getenv("EXT_DIST_PATH"); v != "" {
		return v
	}
	// Prefer dist/ next to the binary (a standalone deploy); fall back to ../dist (running from
	// daemon/ inside the repo during development).
	next := filepath.Join(exeDir(), "dist")
	if st, err := os.Stat(next); err == nil && st.IsDir() {
		return next
	}
	return filepath.Join(exeDir(), "..", "dist")
}

// ---- Chrome discovery -------------------------------------------------------

func findChrome() (string, error) {
	var candidates []string
	if env := os.Getenv("CHROME_PATH"); env != "" {
		candidates = append(candidates, env)
	}
	switch runtime.GOOS {
	case "darwin":
		candidates = append(candidates, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
	case "windows":
		for _, envVar := range []string{"LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)"} {
			if v := os.Getenv(envVar); v != "" {
				candidates = append(candidates, filepath.Join(v, "Google", "Chrome", "Application", "chrome.exe"))
			}
		}
	default: // linux and friends
		candidates = append(candidates,
			"/usr/bin/google-chrome-stable",
			"/usr/bin/google-chrome",
			"/usr/bin/chromium-browser",
			"/usr/bin/chromium",
		)
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return c, nil
		}
	}
	return "", fmt.Errorf("could not find a Chrome executable. Checked:\n%s\nSet the CHROME_PATH environment variable to chrome's full path", strings.Join(candidates, "\n"))
}

func slugify(program string) (string, error) {
	s := strings.ToLower(strings.TrimSpace(program))
	s = regexp.MustCompile(`[^a-z0-9._-]+`).ReplaceAllString(s, "_")
	s = strings.Trim(s, "_")
	if s == "" {
		return "", fmt.Errorf("`program` must be a non-empty name identifying the target (e.g. \"uniqlo_h1\"), so its Chrome profile can be reused across calls")
	}
	return s, nil
}

// ---- Session bookkeeping ----------------------------------------------------

type session struct {
	program    string
	profileDir string
	proc       *exec.Cmd
	createdAt  time.Time

	mu    sync.Mutex
	conn  *websocket.Conn
	alive bool

	writeMu sync.Mutex
}

func (s *session) connected() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.conn != nil
}

var (
	sessions   = map[string]*session{}
	sessionsMu sync.Mutex

	programLocks sync.Map // program -> *sync.Mutex, serializes launch/reuse per program

	pendingJobs = map[string]chan map[string]interface{}{}
	pendingMu   sync.Mutex
)

func lockFor(program string) *sync.Mutex {
	v, _ := programLocks.LoadOrStore(program, &sync.Mutex{})
	return v.(*sync.Mutex)
}

func getSession(program string) (*session, bool) {
	sessionsMu.Lock()
	defer sessionsMu.Unlock()
	s, ok := sessions[program]
	return s, ok
}

func spawnChrome(program, profileDir string) (*exec.Cmd, error) {
	chromePath, err := findChrome()
	if err != nil {
		return nil, err
	}
	pairURL := fmt.Sprintf("http://127.0.0.1:%d/pair?session=%s", port, program)
	cmd := exec.Command(chromePath,
		"--user-data-dir="+profileDir,
		"--load-extension="+extDistPath,
		"--disable-extensions-except="+extDistPath,
		"--no-first-run",
		"--no-default-browser-check",
		pairURL,
	)
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return cmd, nil
}

// getConnectedSession returns a session for `program` with a live WebSocket connection,
// (re)launching Chrome against that program's (reused) profile dir if necessary. Serialized per
// program so two concurrent calls for a brand-new program never spawn Chrome twice.
func getConnectedSession(program string) (*session, error) {
	lk := lockFor(program)
	lk.Lock()
	defer lk.Unlock()

	s, ok := getSession(program)
	if !ok || !s.alive {
		profileDir := filepath.Join(profilesDir, program) // deterministic: same dir every time for this program
		if err := os.MkdirAll(profileDir, 0o755); err != nil {
			return nil, err
		}
		proc, err := spawnChrome(program, profileDir)
		if err != nil {
			return nil, err
		}
		s = &session{program: program, profileDir: profileDir, proc: proc, createdAt: time.Now(), alive: true}
		sessionsMu.Lock()
		sessions[program] = s
		sessionsMu.Unlock()
		go func() {
			_ = proc.Wait()
			s.mu.Lock()
			s.alive = false
			s.conn = nil
			s.mu.Unlock()
		}()
	}

	deadline := time.Now().Add(pairTimeout)
	for !s.connected() {
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("timed out waiting for the extension to pair. Check that Chrome opened and the extension loaded (chrome://extensions on that profile)")
		}
		time.Sleep(300 * time.Millisecond)
	}
	return s, nil
}

func sendJob(s *session, tool string, args map[string]interface{}) (map[string]interface{}, error) {
	s.mu.Lock()
	conn := s.conn
	s.mu.Unlock()
	if conn == nil {
		return nil, fmt.Errorf("extension is not connected (Chrome may have been closed, or the service worker hasn't reconnected yet — try again in a few seconds)")
	}
	id := randomID()
	ch := make(chan map[string]interface{}, 1)
	pendingMu.Lock()
	pendingJobs[id] = ch
	pendingMu.Unlock()
	defer func() {
		pendingMu.Lock()
		delete(pendingJobs, id)
		pendingMu.Unlock()
	}()

	msg := map[string]interface{}{"type": "job", "id": id, "tool": tool, "args": args}
	s.writeMu.Lock()
	err := conn.WriteJSON(msg)
	s.writeMu.Unlock()
	if err != nil {
		return nil, fmt.Errorf("failed to send to extension: %w", err)
	}

	select {
	case r := <-ch:
		return r, nil
	case <-time.After(jobTimeout):
		return nil, fmt.Errorf("tool %s timed out after %s", tool, jobTimeout)
	}
}

func stopSession(program string, purgeProfile bool) bool {
	sessionsMu.Lock()
	s, ok := sessions[program]
	if ok {
		delete(sessions, program)
	}
	sessionsMu.Unlock()
	if !ok {
		return false
	}
	_ = s.proc.Process.Kill()
	s.mu.Lock()
	if s.conn != nil {
		_ = s.conn.Close()
	}
	s.mu.Unlock()
	if purgeProfile {
		_ = os.RemoveAll(s.profileDir)
	}
	return true
}

func randomID() string {
	b := make([]byte, 16)
	rand.Read(b)
	return fmt.Sprintf("%x", b)
}

// ---- auth_login / auth_export_session glue ---------------------------------

var (
	statusRe = regexp.MustCompile(`Status:\s*(\w+)`)
	sidRe    = regexp.MustCompile(`session_id:\s*(\S+)`)
	exportRe = regexp.MustCompile(`(?s)Full export.*?:\n(.*)$`)
)

func runLogin(s *session, body map[string]interface{}) map[string]interface{} {
	args := map[string]interface{}{}
	for _, k := range []string{"url", "username", "password", "totp_secret", "email_otp", "sms_otp", "scope", "success_url_pattern", "success_text", "session_id"} {
		if v, ok := body[k]; ok {
			args[k] = v
		}
	}
	r, err := sendJob(s, "auth_login", args)
	if err != nil {
		return map[string]interface{}{"error": err.Error()}
	}
	ok, _ := r["ok"].(bool)
	if !ok {
		return map[string]interface{}{"error": fmt.Sprintf("%v", r["error"])}
	}
	text := resultText(r["result"])
	out := map[string]interface{}{
		"status":          firstMatch(statusRe, text),
		"auth_session_id": firstMatch(sidRe, text),
		"detail":          text,
	}
	autoExport := true
	if v, ok := body["auto_export"].(bool); ok {
		autoExport = v
	}
	if out["status"] == "success" && autoExport {
		ex, err := sendJob(s, "auth_export_session", map[string]interface{}{"save_files": false})
		if err == nil {
			if exOk, _ := ex["ok"].(bool); exOk {
				exText := resultText(ex["result"])
				if m := exportRe.FindStringSubmatch(exText); m != nil {
					var parsed interface{}
					if json.Unmarshal([]byte(m[1]), &parsed) == nil {
						out["session"] = parsed
					}
				}
			}
		}
	}
	return out
}

func resultText(result interface{}) string {
	switch v := result.(type) {
	case string:
		return v
	case map[string]interface{}:
		if t, ok := v["text"].(string); ok {
			return t
		}
	}
	return ""
}

func firstMatch(re *regexp.Regexp, s string) string {
	m := re.FindStringSubmatch(s)
	if m == nil {
		return ""
	}
	return m[1]
}

// ---- HTTP -------------------------------------------------------------------

func writeJSON(w http.ResponseWriter, code int, body interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	_ = enc.Encode(body)
}

func readJSONBody(r *http.Request) (map[string]interface{}, error) {
	defer r.Body.Close()
	data, err := io.ReadAll(r.Body)
	if err != nil {
		return nil, err
	}
	body := map[string]interface{}{}
	if len(data) == 0 {
		return body, nil
	}
	if err := json.Unmarshal(data, &body); err != nil {
		return nil, err
	}
	return body, nil
}

const pairPageTmpl = `<!DOCTYPE html><html><body style="font:14px monospace;padding:2em">
<p id="s">Pairing with the login-automation extension…</p>
<script>
chrome.runtime.sendMessage("%s", { type: "pair", wsUrl: "%s", session: "%s" }, (resp) => {
  document.getElementById("s").textContent = (resp && resp.ok) ? "Paired. You can leave this tab open." : "Pairing failed: " + (chrome.runtime.lastError ? chrome.runtime.lastError.message : "no response");
});
</script></body></html>`

var upgrader = websocket.Upgrader{
	CheckOrigin: func(r *http.Request) bool { return true }, // 127.0.0.1-only server; same-machine Chrome is the only expected caller
}

func main() {
	if st, err := os.Stat(extDistPath); err != nil || !st.IsDir() {
		log.Fatalf("Extension build not found at %s. Run \"npm run build\" in the project root first (on this machine, or copy the built dist/ folder next to this binary).", extDistPath)
	}
	if err := os.MkdirAll(profilesDir, 0o755); err != nil {
		log.Fatal(err)
	}

	mux := http.NewServeMux()

	mux.HandleFunc("GET /pair", func(w http.ResponseWriter, r *http.Request) {
		s := r.URL.Query().Get("session")
		wsURL := fmt.Sprintf("ws://127.0.0.1:%d/bridge?session=%s", port, s)
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(w, pairPageTmpl, extensionID, wsURL, s)
	})

	mux.HandleFunc("GET /sessions", func(w http.ResponseWriter, r *http.Request) {
		sessionsMu.Lock()
		list := make([]map[string]interface{}, 0, len(sessions))
		for program, s := range sessions {
			list = append(list, map[string]interface{}{
				"program": program, "connected": s.connected(), "createdAt": s.createdAt, "profileDir": s.profileDir,
			})
		}
		sessionsMu.Unlock()
		writeJSON(w, 200, list)
	})

	mux.HandleFunc("GET /sessions/{program}", func(w http.ResponseWriter, r *http.Request) {
		program := r.PathValue("program")
		s, ok := getSession(program)
		if !ok {
			writeJSON(w, 404, map[string]string{"error": "unknown or not-yet-launched program"})
			return
		}
		writeJSON(w, 200, map[string]interface{}{"program": program, "connected": s.connected(), "createdAt": s.createdAt, "profileDir": s.profileDir})
	})

	mux.HandleFunc("DELETE /sessions/{program}", func(w http.ResponseWriter, r *http.Request) {
		program := r.PathValue("program")
		purge := r.URL.Query().Get("purge") == "true"
		ok := stopSession(program, purge)
		code := 404
		if ok {
			code = 200
		}
		writeJSON(w, code, map[string]interface{}{"stopped": ok, "profilePurged": ok && purge})
	})

	mux.HandleFunc("POST /login", func(w http.ResponseWriter, r *http.Request) {
		body, err := readJSONBody(r)
		if err != nil {
			writeJSON(w, 400, map[string]string{"error": "invalid JSON body"})
			return
		}
		urlStr, _ := body["url"].(string)
		username, _ := body["username"].(string)
		password, _ := body["password"].(string)
		if urlStr == "" || username == "" || password == "" {
			writeJSON(w, 400, map[string]string{"error": "url, username and password are required"})
			return
		}
		programRaw, _ := body["program"].(string)
		program, err := slugify(programRaw)
		if err != nil {
			writeJSON(w, 400, map[string]string{"error": err.Error()})
			return
		}
		s, err := getConnectedSession(program)
		if err != nil {
			writeJSON(w, 504, map[string]string{"error": err.Error()})
			return
		}
		result := runLogin(s, body)
		result["program"] = program
		writeJSON(w, 200, result)
	})

	mux.HandleFunc("POST /sessions/{program}/resume", func(w http.ResponseWriter, r *http.Request) {
		program := r.PathValue("program")
		body, err := readJSONBody(r)
		if err != nil {
			writeJSON(w, 400, map[string]string{"error": "invalid JSON body"})
			return
		}
		if _, ok := body["session_id"].(string); !ok {
			writeJSON(w, 400, map[string]string{"error": "session_id (from the earlier auth_login response) is required"})
			return
		}
		s, err := getConnectedSession(program)
		if err != nil {
			writeJSON(w, 504, map[string]string{"error": err.Error()})
			return
		}
		result := runLogin(s, body)
		result["program"] = program
		writeJSON(w, 200, result)
	})

	mux.HandleFunc("POST /sessions/{program}/export", func(w http.ResponseWriter, r *http.Request) {
		program := r.PathValue("program")
		s, ok := getSession(program)
		if !ok {
			writeJSON(w, 404, map[string]string{"error": "unknown or not-yet-launched program"})
			return
		}
		body, _ := readJSONBody(r)
		saveFiles := false
		if v, ok := body["save_files"].(bool); ok {
			saveFiles = v
		}
		args := map[string]interface{}{"save_files": saveFiles}
		if v, ok := body["domains"]; ok {
			args["domains"] = v
		}
		r2, err := sendJob(s, "auth_export_session", args)
		if err != nil {
			writeJSON(w, 502, map[string]string{"error": err.Error()})
			return
		}
		if ok, _ := r2["ok"].(bool); ok {
			writeJSON(w, 200, r2["result"])
		} else {
			writeJSON(w, 502, map[string]interface{}{"error": r2["error"]})
		}
	})

	mux.HandleFunc("/bridge", func(w http.ResponseWriter, r *http.Request) {
		program := r.URL.Query().Get("session")
		s, ok := getSession(program)
		if !ok {
			http.Error(w, "unknown session", http.StatusNotFound)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		s.mu.Lock()
		s.conn = conn
		s.mu.Unlock()

		for {
			_, data, err := conn.ReadMessage()
			if err != nil {
				break
			}
			var msg map[string]interface{}
			if json.Unmarshal(data, &msg) != nil {
				continue
			}
			if t, _ := msg["type"].(string); t == "image" {
				continue // forwarded for logging only; the Chrome window is already visible
			}
			if id, ok := msg["id"].(string); ok {
				pendingMu.Lock()
				ch, ok2 := pendingJobs[id]
				if ok2 {
					delete(pendingJobs, id)
				}
				pendingMu.Unlock()
				if ok2 {
					ch <- msg
				}
			}
		}
		s.mu.Lock()
		if s.conn == conn {
			s.conn = nil
		}
		s.mu.Unlock()
	})

	addr := fmt.Sprintf("127.0.0.1:%d", port)
	log.Printf("Login-automation daemon on http://%s (extension dist: %s)", addr, extDistPath)
	log.Printf("Profiles persist under %s — one per program, reused across calls and restarts.", profilesDir)
	log.Fatal(http.ListenAndServe(addr, mux))
}
