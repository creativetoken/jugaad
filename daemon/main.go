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
// Set LLM_BASE_URL (and LLM_API_KEY, LLM_MODEL, LLM_VISION=true) and the daemon pushes that
// provider config to the extension right after it pairs — a brand-new profile is then ready to use
// immediately, with no manual side-panel Settings step. Leave LLM_BASE_URL unset to skip this and
// configure each profile by hand instead.
//
// This is a local, single-operator tool. By default it binds to 127.0.0.1 only. Set BIND_ADDR to
// 0.0.0.0 (or this machine's LAN IP) to reach it from other devices on your network — doing so
// requires API_TOKEN to be set too (the daemon refuses to start otherwise), and every action route
// then requires "Authorization: Bearer <token>". /pair and /bridge stay loopback-only regardless,
// since the Chrome this daemon drives always runs on the same machine as the daemon itself. Single
// static binary — no runtime deps on the target machine. Cross-compile for Windows from anywhere with:
//
//	GOOS=windows GOARCH=amd64 go build -o daemon.exe .
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math/rand"
	"net"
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
	port        = envInt("BRIDGE_PORT", 8765)
	bindAddr    = resolvePath(os.Getenv("BIND_ADDR"), "127.0.0.1") // set to 0.0.0.0, or this machine's LAN IP, to reach it from other devices
	apiToken    = os.Getenv("API_TOKEN")                           // required whenever bindAddr isn't loopback
	extDistPath = resolveExtDistPath()
	profilesDir = resolvePath(os.Getenv("PROFILES_DIR"), filepath.Join(exeDir(), "profiles"))
	jobTimeout  = 90 * time.Second
	taskTimeout = 5 * time.Minute
	pairTimeout = 45 * time.Second

	// Pushed to the extension right after it connects, so a brand-new profile never needs a manual
	// side-panel Settings visit. Leave LLM_BASE_URL unset to skip this and keep the old manual flow.
	llmBaseURL = os.Getenv("LLM_BASE_URL")
	llmAPIKey  = os.Getenv("LLM_API_KEY")
	llmModel   = os.Getenv("LLM_MODEL")
	llmVision  = os.Getenv("LLM_VISION") == "true"
)

func isLoopbackAddr(addr string) bool {
	if addr == "localhost" {
		return true
	}
	ip := net.ParseIP(addr)
	return ip != nil && ip.IsLoopback()
}

// isLoopbackRemote reports whether the request's own connection came from this machine. /pair and
// /bridge must only ever be reached by Chrome processes this daemon itself spawned, which always
// run on the same machine it does — so these two stay loopback-only no matter what bindAddr is.
func isLoopbackRemote(r *http.Request) bool {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// requireAuth gates the action/data routes with a bearer token when one is configured. When
// bindAddr is non-loopback, main() refuses to start without apiToken set, so in practice this is
// always enforced for anything reachable off-machine.
func requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if apiToken != "" {
			got := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
			if got == "" || got != apiToken {
				writeJSON(w, 401, map[string]string{"error": "missing or invalid Authorization: Bearer <token>"})
				return
			}
		}
		next(w, r)
	}
}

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

	// pending tracks this session's own in-flight sendMessage() calls, so that losing the connection
	// (Chrome closed/killed/crashed) can resolve all of them immediately with a clear error instead of
	// leaving each one to silently block out its own timeout. This is what makes "jugaad stop" (or any
	// DELETE /sessions/{program}) a real cancel for a /task or /login still in flight on another call.
	pendingMu sync.Mutex
	pending   map[string]chan map[string]interface{}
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
)

// stepInfo is the most recent "step" event a running /task posted — a liveness signal for a caller
// polling GET /sessions/{program}/status while the long-running POST is still blocked, so it can
// tell "still working" apart from "stuck" without touching the browser itself.
type stepInfo struct {
	Seq  int       `json:"seq"`
	Kind string    `json:"kind"` // "tool_call" | "tool_result"
	Tool string    `json:"tool"`
	At   time.Time `json:"at"`
}

var (
	lastStep   = map[string]stepInfo{} // program -> most recent step of its in-flight task, if any
	lastStepMu sync.Mutex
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

// goldenProfileDir is a one-time, hand-prepared profile: launch Chrome against it manually once,
// turn on Developer mode yourself in chrome://extensions, then close Chrome. Every brand-new
// program profile after that gets seeded from it instead of starting blank.
func goldenProfileDir() string { return filepath.Join(profilesDir, "_golden") }

// seedDevMode tries to carry a genuinely-toggled "Developer mode" into a brand-new profile by
// copying it from goldenProfileDir(), instead of writing the preference ourselves. Chrome protects
// this specific preference with an integrity check tied to a real user action — a value we write by
// hand gets silently detected and reset (see "tracked_preferences_reset" in Preferences) — so this
// only has a chance of surviving if that check isn't also tied to this exact profile's own path or
// identity. Falls back to doing nothing if there's no golden profile yet, or it hasn't been closed
// (Chrome holds these files open while running — copying mid-run would copy a stale/locked file).
// Never touches a profile that's already run once itself.
func seedDevMode(profileDir string) error {
	prefsPath := filepath.Join(profileDir, "Default", "Preferences")
	if _, err := os.Stat(prefsPath); err == nil {
		return nil // already initialized by a previous launch; don't touch it
	}
	golden := goldenProfileDir()
	goldenPrefs := filepath.Join(golden, "Default", "Preferences")
	if _, err := os.Stat(goldenPrefs); err != nil {
		return fmt.Errorf("no golden profile at %s — see README for the one-time setup", golden)
	}
	if err := os.MkdirAll(filepath.Join(profileDir, "Default"), 0o755); err != nil {
		return err
	}
	if err := copyFile(filepath.Join(golden, "Local State"), filepath.Join(profileDir, "Local State")); err != nil {
		return fmt.Errorf("copying Local State: %w", err)
	}
	if err := copyFile(goldenPrefs, prefsPath); err != nil {
		return fmt.Errorf("copying Preferences: %w", err)
	}
	return nil
}

func copyFile(src, dst string) error {
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return os.WriteFile(dst, data, 0o644)
}

func spawnChrome(program, profileDir string) (*exec.Cmd, error) {
	chromePath, err := findChrome()
	if err != nil {
		return nil, err
	}
	if err := seedDevMode(profileDir); err != nil {
		log.Printf("[%s] warning: could not pre-seed developer mode (%v) — you may need to enable it manually in chrome://extensions once", program, err)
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
		s = &session{program: program, profileDir: profileDir, proc: proc, createdAt: time.Now(), alive: true, pending: map[string]chan map[string]interface{}{}}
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

// sendMessage delivers any payload to the extension and waits for its id-matched reply, or times
// out after `timeout`. `payload` must not already contain "id" — one is assigned here.
func sendMessage(s *session, payload map[string]interface{}, timeout time.Duration) (map[string]interface{}, error) {
	s.mu.Lock()
	conn := s.conn
	s.mu.Unlock()
	if conn == nil {
		return nil, fmt.Errorf("extension is not connected (Chrome may have been closed, or the service worker hasn't reconnected yet — try again in a few seconds)")
	}
	id := randomID()
	payload["id"] = id
	ch := make(chan map[string]interface{}, 1)
	s.pendingMu.Lock()
	s.pending[id] = ch
	s.pendingMu.Unlock()
	defer func() {
		s.pendingMu.Lock()
		delete(s.pending, id)
		s.pendingMu.Unlock()
	}()

	s.writeMu.Lock()
	err := conn.WriteJSON(payload)
	s.writeMu.Unlock()
	if err != nil {
		return nil, fmt.Errorf("failed to send to extension: %w", err)
	}

	select {
	case r := <-ch:
		return r, nil
	case <-time.After(timeout):
		return nil, fmt.Errorf("timed out after %s", timeout)
	}
}

func sendJob(s *session, tool string, args map[string]interface{}) (map[string]interface{}, error) {
	return sendMessage(s, map[string]interface{}{"type": "job", "tool": tool, "args": args}, jobTimeout)
}

// sendTask runs a natural-language instruction through the model's own tool-use loop (same as the
// side panel), which can take many steps — a much longer budget than a single tool call.
func sendTask(s *session, prompt string) (map[string]interface{}, error) {
	return sendMessage(s, map[string]interface{}{"type": "task", "prompt": prompt}, taskTimeout)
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

// withClosed adds a "closed" field to an /act or /task result so close_after's effect is visible
// in the response, instead of only being observable by watching the Chrome window disappear.
// requested is only set when the caller actually asked for close_after; absent otherwise, so a
// normal call's response shape doesn't change.
func withClosed(result interface{}, requested, closed bool) interface{} {
	if !requested {
		return result
	}
	m, ok := result.(map[string]interface{})
	if !ok {
		m = map[string]interface{}{"result": result}
	}
	m["closed"] = closed
	return m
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

// excerptMarker is where auth.ts appends a raw, unescaped dump of whatever the live page's text
// contains. A page under test can put arbitrary text there, so none of the status-line regexes
// above (or missingRe/totpRe below) may run against anything at or after this marker: otherwise a
// page could forge its own "Status: success" or "totp_secret: ..." line and have it picked up as if
// the tool itself had emitted it.
const excerptMarker = "\n\nWhat the page actually shows (first lines):\n"

// meta strips the untrusted page excerpt so only text the tool itself generated is pattern-matched.
func meta(text string) string {
	if i := strings.Index(text, excerptMarker); i >= 0 {
		return text[:i]
	}
	return text
}

// loginTimeout is longer than jobTimeout: finding the entry point and the form can take several
// model/vision round-trips on a site with no accessible-name hints (unlabeled icon-only triggers),
// each with its own network latency, plus page-settle waits between retries.
const loginTimeout = 3 * time.Minute

func runLogin(s *session, body map[string]interface{}) map[string]interface{} {
	args := map[string]interface{}{}
	for _, k := range []string{"url", "username", "password", "totp_secret", "email_otp", "sms_otp", "scope", "success_url_pattern", "success_text", "session_id"} {
		if v, ok := body[k]; ok {
			args[k] = v
		}
	}
	r, err := sendMessage(s, map[string]interface{}{"type": "job", "tool": "auth_login", "args": args}, loginTimeout)
	if err != nil {
		return map[string]interface{}{"error": err.Error()}
	}
	ok, _ := r["ok"].(bool)
	if !ok {
		return map[string]interface{}{"error": fmt.Sprintf("%v", r["error"])}
	}
	text := resultText(r["result"])
	mt := meta(text)
	out := map[string]interface{}{
		"status":          firstMatch(statusRe, mt),
		"auth_session_id": firstMatch(sidRe, mt),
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

var (
	missingRe = regexp.MustCompile(`(?m)^missing:\s*(.+)$`)
	totpRe    = regexp.MustCompile(`(?m)^totp_secret:\s*([A-Z2-7]+)\s*$`)
)

// signupTimeout is longer than jobTimeout: a sign-up reads the form with the model once per page.
const signupTimeout = 4 * time.Minute

// runSignup creates an account through auth_signup. Its statuses are login's plus need_input; a paused
// signup resumes through /sessions/{program}/resume like a login.
func runSignup(s *session, body map[string]interface{}) map[string]interface{} {
	args := map[string]interface{}{}
	for _, k := range []string{"url", "fields", "scope", "success_url_pattern", "success_text"} {
		if v, ok := body[k]; ok {
			args[k] = v
		}
	}
	r, err := sendMessage(s, map[string]interface{}{"type": "job", "tool": "auth_signup", "args": args}, signupTimeout)
	if err != nil {
		return map[string]interface{}{"error": err.Error()}
	}
	if ok, _ := r["ok"].(bool); !ok {
		return map[string]interface{}{"error": fmt.Sprintf("%v", r["error"])}
	}
	text := resultText(r["result"])
	mt := meta(text)
	out := map[string]interface{}{
		"status":          firstMatch(statusRe, mt),
		"auth_session_id": firstMatch(sidRe, mt),
		"detail":          text,
	}
	if m := firstMatch(missingRe, mt); m != "" {
		var labels []string
		for _, l := range strings.Split(m, ";") {
			if l = strings.TrimSpace(l); l != "" {
				labels = append(labels, l)
			}
		}
		out["fields"] = labels
	}
	if t := firstMatch(totpRe, mt); t != "" {
		out["totp_secret"] = t
	}
	if out["status"] == "success" {
		if ex, err := sendJob(s, "auth_export_session", map[string]interface{}{"save_files": false}); err == nil {
			if exOk, _ := ex["ok"].(bool); exOk {
				if m := exportRe.FindStringSubmatch(resultText(ex["result"])); m != nil {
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
	if !isLoopbackAddr(bindAddr) && apiToken == "" {
		log.Fatal("BIND_ADDR is set to a non-local address but API_TOKEN is not set. Refusing to start: without a token, " +
			"anyone who can reach this port can log into your accounts and drive this browser. Set API_TOKEN to a long random value.")
	}
	if !isLoopbackAddr(bindAddr) {
		log.Printf("WARNING: listening on %s, not just this machine. Everything on your network that can reach port %d can call this API "+
			"(with the token). It is still plain HTTP — credentials and the token travel unencrypted on your LAN. Do not forward this port "+
			"through your router to the internet; use a VPN (e.g. Tailscale) if you need it reachable from outside your LAN.", bindAddr, port)
	}

	mux := http.NewServeMux()

	mux.HandleFunc("GET /pair", func(w http.ResponseWriter, r *http.Request) {
		if !isLoopbackRemote(r) {
			http.Error(w, "forbidden: pairing is only ever done by Chrome on this machine", http.StatusForbidden)
			return
		}
		s := r.URL.Query().Get("session")
		wsURL := fmt.Sprintf("ws://127.0.0.1:%d/bridge?session=%s", port, s)
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(w, pairPageTmpl, extensionID, wsURL, s)
	})

	mux.HandleFunc("GET /sessions", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		sessionsMu.Lock()
		list := make([]map[string]interface{}, 0, len(sessions))
		for program, s := range sessions {
			list = append(list, map[string]interface{}{
				"program": program, "connected": s.connected(), "createdAt": s.createdAt, "profileDir": s.profileDir,
			})
		}
		sessionsMu.Unlock()
		writeJSON(w, 200, list)
	}))

	mux.HandleFunc("GET /sessions/{program}", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		program := r.PathValue("program")
		s, ok := getSession(program)
		if !ok {
			writeJSON(w, 404, map[string]string{"error": "unknown or not-yet-launched program"})
			return
		}
		writeJSON(w, 200, map[string]interface{}{"program": program, "connected": s.connected(), "createdAt": s.createdAt, "profileDir": s.profileDir})
	}))

	// GET /sessions/{program}/status — a liveness check for a /task call that's still blocked:
	// the most recent tool call/result it's posted, and how long ago. Safe to poll as often as you
	// like (an in-memory lookup, no browser interaction), including from another terminal while the
	// original POST /task is still in flight. "active": false just means no task has posted a step
	// recently — a single tool call via /act doesn't post steps, so this is specifically for /task.
	mux.HandleFunc("GET /sessions/{program}/status", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		program := r.PathValue("program")
		lastStepMu.Lock()
		info, ok := lastStep[program]
		lastStepMu.Unlock()
		if !ok {
			writeJSON(w, 200, map[string]interface{}{"program": program, "active": false})
			return
		}
		writeJSON(w, 200, map[string]interface{}{
			"program": program, "active": true, "seq": info.Seq, "kind": info.Kind, "tool": info.Tool,
			"secondsAgo": time.Since(info.At).Seconds(),
		})
	}))

	mux.HandleFunc("DELETE /sessions/{program}", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		program := r.PathValue("program")
		purge := r.URL.Query().Get("purge") == "true"
		ok := stopSession(program, purge)
		code := 404
		if ok {
			code = 200
		}
		writeJSON(w, code, map[string]interface{}{"stopped": ok, "profilePurged": ok && purge})
	}))

	mux.HandleFunc("POST /login", requireAuth(func(w http.ResponseWriter, r *http.Request) {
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
	}))

	// POST /signup — create an account: {program, url, fields: {email, password, name?, username?, phone?, ...}}.
	// Fills only the fields given; returns need_input with the missing labels when the form wants more.
	mux.HandleFunc("POST /signup", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		body, err := readJSONBody(r)
		if err != nil {
			writeJSON(w, 400, map[string]string{"error": "invalid JSON body"})
			return
		}
		urlStr, _ := body["url"].(string)
		fields, _ := body["fields"].(map[string]interface{})
		if urlStr == "" || len(fields) == 0 {
			writeJSON(w, 400, map[string]string{"error": "url and fields are required"})
			return
		}
		if _, hasEmail := fields["email"]; !hasEmail {
			if _, hasUser := fields["username"]; !hasUser {
				writeJSON(w, 400, map[string]string{"error": "fields needs email or username"})
				return
			}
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
		result := runSignup(s, body)
		result["program"] = program
		writeJSON(w, 200, result)
	}))

	mux.HandleFunc("POST /sessions/{program}/resume", requireAuth(func(w http.ResponseWriter, r *http.Request) {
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
	}))

	mux.HandleFunc("POST /sessions/{program}/export", requireAuth(func(w http.ResponseWriter, r *http.Request) {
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
	}))

	// POST /sessions/{program}/act — call one named tool directly (navigate, computer, read_page,
	// read_network, find, form_input, ... any tool the extension has). No LLM in the loop; you give
	// exact args, you get the exact tool result back. Good for "click this", "give me the network log".
	mux.HandleFunc("POST /sessions/{program}/act", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		program := r.PathValue("program")
		body, err := readJSONBody(r)
		if err != nil {
			writeJSON(w, 400, map[string]string{"error": "invalid JSON body"})
			return
		}
		tool, _ := body["tool"].(string)
		if tool == "" {
			writeJSON(w, 400, map[string]string{"error": "`tool` is required, e.g. \"navigate\", \"computer\", \"read_network\", \"find\""})
			return
		}
		args, _ := body["args"].(map[string]interface{})
		closeAfter, _ := body["close_after"].(bool)
		s, err := getConnectedSession(program)
		if err != nil {
			writeJSON(w, 504, map[string]string{"error": err.Error()})
			return
		}
		r2, err := sendJob(s, tool, args)
		closed := false
		if closeAfter {
			closed = stopSession(program, false)
		}
		if err != nil {
			writeJSON(w, 502, map[string]string{"error": err.Error()})
			return
		}
		if ok, _ := r2["ok"].(bool); ok {
			writeJSON(w, 200, withClosed(r2["result"], closeAfter, closed))
		} else {
			writeJSON(w, 502, map[string]interface{}{"error": r2["error"]})
		}
	}))

	// POST /sessions/{program}/task — a natural-language instruction. The model decides which tools
	// to call and in what order (navigate, click, read the page, pull network requests, ...), same
	// as typing into the side panel. Returns the final answer plus every tool call/result and any
	// screenshots taken along the way, so you get data back, not just prose.
	mux.HandleFunc("POST /sessions/{program}/task", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		program := r.PathValue("program")
		body, err := readJSONBody(r)
		if err != nil {
			writeJSON(w, 400, map[string]string{"error": "invalid JSON body"})
			return
		}
		prompt, _ := body["prompt"].(string)
		if prompt == "" {
			writeJSON(w, 400, map[string]string{"error": "`prompt` is required, e.g. \"go to the checkout page and list every request it makes\""})
			return
		}
		closeAfter, _ := body["close_after"].(bool)
		s, err := getConnectedSession(program)
		if err != nil {
			writeJSON(w, 504, map[string]string{"error": err.Error()})
			return
		}
		r2, err := sendTask(s, prompt)
		closed := false
		if closeAfter {
			closed = stopSession(program, false)
		}
		if err != nil {
			writeJSON(w, 502, map[string]string{"error": err.Error()})
			return
		}
		if ok, _ := r2["ok"].(bool); ok {
			writeJSON(w, 200, withClosed(r2["result"], closeAfter, closed))
		} else {
			writeJSON(w, 502, map[string]interface{}{"error": r2["error"]})
		}
	}))

	mux.HandleFunc("/bridge", func(w http.ResponseWriter, r *http.Request) {
		if !isLoopbackRemote(r) {
			http.Error(w, "forbidden: the extension's bridge connection must come from this machine", http.StatusForbidden)
			return
		}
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
		handleBridgeConn(s, conn, program)
	})

	addr := fmt.Sprintf("%s:%d", bindAddr, port)
	log.Printf("Login-automation daemon on http://%s (extension dist: %s)", addr, extDistPath)
	log.Printf("Profiles persist under %s — one per program, reused across calls and restarts.", profilesDir)
	if llmBaseURL != "" {
		log.Printf("Auto-configure on: new profiles will be pushed baseUrl=%s model=%q vision=%v", llmBaseURL, llmModel, llmVision)
	} else {
		log.Printf("Auto-configure off: no LLM_* env vars set — each new profile needs its side-panel Settings filled in once.")
	}
	log.Fatal(http.ListenAndServe(addr, mux))
}

// handleBridgeConn owns one extension WebSocket connection end to end: registers it on the session,
// pushes auto-configure, dispatches every incoming message (step/image/job-or-task result) until the
// connection breaks, then — if this was still the session's active connection, not a stale one a
// newer connection already replaced — cancels anything still waiting on it. Pulled out of the mux
// handler above so it's callable directly from a test with a fake session and no real Chrome/extension.
func handleBridgeConn(s *session, conn *websocket.Conn, program string) {
	s.mu.Lock()
	s.conn = conn
	s.mu.Unlock()

	if llmBaseURL != "" {
		log.Printf("[%s] pushing LLM config to the extension (baseUrl=%s model=%q)", program, llmBaseURL, llmModel)
		s.writeMu.Lock()
		if err := conn.WriteJSON(map[string]interface{}{
			"type": "configure",
			"cfg": map[string]interface{}{
				"baseUrl": llmBaseURL,
				"apiKey":  llmAPIKey,
				"model":   llmModel,
			},
			"vision": llmVision,
		}); err != nil {
			log.Printf("[%s] failed to push LLM config: %v", program, err)
		}
		s.writeMu.Unlock()
	}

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
		if t, _ := msg["type"].(string); t == "step" {
			tool, _ := msg["tool"].(string)
			kind, _ := msg["kind"].(string)
			lastStepMu.Lock()
			lastStep[program] = stepInfo{Seq: lastStep[program].Seq + 1, Kind: kind, Tool: tool, At: time.Now()}
			lastStepMu.Unlock()
			continue
		}
		if id, ok := msg["id"].(string); ok {
			s.pendingMu.Lock()
			ch, ok2 := s.pending[id]
			if ok2 {
				delete(s.pending, id)
			}
			s.pendingMu.Unlock()
			if ok2 {
				lastStepMu.Lock()
				delete(lastStep, program) // the job/task this belonged to is done; status shouldn't show stale progress
				lastStepMu.Unlock()
				ch <- msg
			}
		}
	}
	s.mu.Lock()
	isCurrent := s.conn == conn
	if isCurrent {
		s.conn = nil
	}
	s.mu.Unlock()

	// Unblock anything still waiting on this connection instead of leaving each one to silently
	// block out its own timeout — this is what makes "jugaad stop" (or Chrome just closing/
	// crashing on its own) act as a real cancel for a /task or /login another caller is still
	// blocked on, rather than merely killing the browser out from under a caller who has no idea
	// anything happened until their own timeout eventually fires. Only when this was genuinely
	// still the active connection — isCurrent false means a newer one already reconnected in the
	// gap, and its own in-flight calls (already in s.pending) must not be cancelled by this one.
	if isCurrent {
		s.pendingMu.Lock()
		for id, ch := range s.pending {
			delete(s.pending, id)
			ch <- map[string]interface{}{"ok": false, "error": "session connection closed (Chrome was stopped, closed, or crashed) before this call finished"}
		}
		s.pendingMu.Unlock()
		lastStepMu.Lock()
		delete(lastStep, program)
		lastStepMu.Unlock()
	}
}
