// jugaad: a thin command-line client for the login-automation daemon (../daemon). It only ever
// talks HTTP to an already-running daemon — it doesn't launch Chrome, manage profiles, or do
// anything the daemon itself doesn't already expose. Point it at a remote daemon with --base/
// JUGAAD_BASE_URL and --token/JUGAAD_TOKEN the same way you'd set them on a curl call.
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

var (
	baseURL string
	token   string
)

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(1)
	}

	baseURL = envDefault("JUGAAD_BASE_URL", "http://127.0.0.1:8765")
	token = os.Getenv("JUGAAD_TOKEN")

	cmd := os.Args[1]
	args := os.Args[2:]

	switch cmd {
	case "login":
		cmdLogin(args)
	case "signup":
		cmdSignup(args)
	case "resume":
		cmdResume(args)
	case "export":
		cmdExport(args)
	case "act":
		cmdAct(args)
	case "task":
		cmdTask(args)
	case "sessions":
		cmdSessions(args)
	case "session":
		cmdSession(args)
	case "status":
		cmdStatus(args)
	case "stop":
		cmdStop(args)
	case "-h", "--help", "help":
		usage()
	default:
		fmt.Fprintf(os.Stderr, "unknown command: %s\n\n", cmd)
		usage()
		os.Exit(1)
	}
}

func usage() {
	fmt.Fprint(os.Stderr, `jugaad — command-line client for the login-automation daemon

Usage:
  jugaad login   --program NAME --url URL --username U --password P [options]
  jugaad signup  --program NAME --url URL --field email=E --field password=P [--field name=N ...]
  jugaad resume  --program NAME --session-id ID [--email-otp CODE | --sms-otp CODE | --totp CODE]
  jugaad export  --program NAME
  jugaad act     --program NAME --tool TOOL [--args '{"json":"..."}'] [--close-after]
  jugaad task    --program NAME --prompt "natural language instruction" [--close-after]
  jugaad sessions
  jugaad session --program NAME
  jugaad status  --program NAME
  jugaad stop    --program NAME [--purge]

Global, via flag or env:
  --base  / JUGAAD_BASE_URL   daemon address (default http://127.0.0.1:8765)
  --token / JUGAAD_TOKEN      bearer token, only needed if the daemon has API_TOKEN set

login options:
  --totp-secret SECRET        base32 TOTP seed, if the login needs it
  --no-export                 skip the automatic auth_export_session on success

signup options:
  --field KEY=VALUE           repeatable; email, password, name, first_name, last_name, username, phone,
                              accept_terms=true (tick terms boxes), or any other value the form needs.
                              Only given fields are filled; missing required ones come back as need_input.
                              Resume a paused signup with "jugaad resume", like a login.

act --args takes a raw JSON object. Examples:
  jugaad act --program mytest --tool navigate --args '{"url":"https://example.com"}'
  jugaad act --program mytest --tool read_network
`)
}

func envDefault(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

// commonFlags registers --base/--token on top of a command's own flags, so they can be given
// either before or after the subcommand without a second parsing pass.
func commonFlags(fs *flag.FlagSet) {
	fs.StringVar(&baseURL, "base", baseURL, "daemon base URL")
	fs.StringVar(&token, "token", token, "bearer token")
}

func cmdLogin(args []string) {
	fs := flag.NewFlagSet("login", flag.ExitOnError)
	commonFlags(fs)
	program := fs.String("program", "", "program/profile name (required)")
	url := fs.String("url", "", "login page URL (required)")
	username := fs.String("username", "", "username (required)")
	password := fs.String("password", "", "password (required)")
	totpSecret := fs.String("totp-secret", "", "base32 TOTP seed, if needed")
	noExport := fs.Bool("no-export", false, "skip auto auth_export_session on success")
	fs.Parse(args)

	requireAll(fs, map[string]string{"program": *program, "url": *url, "username": *username, "password": *password})

	body := map[string]interface{}{
		"program":  *program,
		"url":      *url,
		"username": *username,
		"password": *password,
	}
	if *totpSecret != "" {
		body["totp_secret"] = *totpSecret
	}
	if *noExport {
		body["auto_export"] = false
	}
	post("/login", body)
}

// fieldFlags collects repeated --field KEY=VALUE flags.
type fieldFlags map[string]string

func (f fieldFlags) String() string { return "" }
func (f fieldFlags) Set(v string) error {
	k, val, ok := strings.Cut(v, "=")
	if !ok || strings.TrimSpace(k) == "" {
		return fmt.Errorf("want KEY=VALUE, got %q", v)
	}
	f[strings.TrimSpace(k)] = val
	return nil
}

func cmdSignup(args []string) {
	fs := flag.NewFlagSet("signup", flag.ExitOnError)
	commonFlags(fs)
	program := fs.String("program", "", "program/profile name (required)")
	url := fs.String("url", "", "sign-up page URL, or a page linking to it (required)")
	fields := fieldFlags{}
	fs.Var(fields, "field", "KEY=VALUE to fill, repeatable (email and password at least)")
	fs.Parse(args)
	requireAll(fs, map[string]string{"program": *program, "url": *url})
	if fields["email"] == "" && fields["username"] == "" {
		fail("give at least --field email=... or --field username=...")
	}
	post("/signup", map[string]interface{}{"program": *program, "url": *url, "fields": map[string]string(fields)})
}

func cmdResume(args []string) {
	fs := flag.NewFlagSet("resume", flag.ExitOnError)
	commonFlags(fs)
	program := fs.String("program", "", "program/profile name (required)")
	sessionID := fs.String("session-id", "", "auth_session_id from the login response (required)")
	emailOTP := fs.String("email-otp", "", "email one-time code")
	smsOTP := fs.String("sms-otp", "", "SMS one-time code")
	totp := fs.String("totp", "", "TOTP code")
	fs.Parse(args)

	requireAll(fs, map[string]string{"program": *program, "session-id": *sessionID})

	body := map[string]interface{}{"session_id": *sessionID}
	if *emailOTP != "" {
		body["email_otp"] = *emailOTP
	}
	if *smsOTP != "" {
		body["sms_otp"] = *smsOTP
	}
	if *totp != "" {
		body["totp"] = *totp
	}
	post("/sessions/"+*program+"/resume", body)
}

func cmdExport(args []string) {
	fs := flag.NewFlagSet("export", flag.ExitOnError)
	commonFlags(fs)
	program := fs.String("program", "", "program/profile name (required)")
	fs.Parse(args)
	requireAll(fs, map[string]string{"program": *program})
	post("/sessions/"+*program+"/export", map[string]interface{}{})
}

func cmdAct(args []string) {
	fs := flag.NewFlagSet("act", flag.ExitOnError)
	commonFlags(fs)
	program := fs.String("program", "", "program/profile name (required)")
	tool := fs.String("tool", "", "tool name, e.g. navigate, read_page, computer (required)")
	argsJSON := fs.String("args", "{}", "tool arguments as a raw JSON object")
	closeAfter := fs.Bool("close-after", false, "close the Chrome window once this call finishes")
	fs.Parse(args)
	requireAll(fs, map[string]string{"program": *program, "tool": *tool})

	var toolArgs map[string]interface{}
	if err := json.Unmarshal([]byte(*argsJSON), &toolArgs); err != nil {
		fail("--args is not valid JSON: %v", err)
	}
	body := map[string]interface{}{"tool": *tool, "args": toolArgs}
	if *closeAfter {
		body["close_after"] = true
	}
	post("/sessions/"+*program+"/act", body)
}

func cmdTask(args []string) {
	fs := flag.NewFlagSet("task", flag.ExitOnError)
	commonFlags(fs)
	program := fs.String("program", "", "program/profile name (required)")
	prompt := fs.String("prompt", "", "natural-language instruction (required)")
	closeAfter := fs.Bool("close-after", false, "close the Chrome window once this call finishes")
	fs.Parse(args)
	requireAll(fs, map[string]string{"program": *program, "prompt": *prompt})
	body := map[string]interface{}{"prompt": *prompt}
	if *closeAfter {
		body["close_after"] = true
	}
	post("/sessions/"+*program+"/task", body)
}

func cmdSessions(args []string) {
	fs := flag.NewFlagSet("sessions", flag.ExitOnError)
	commonFlags(fs)
	fs.Parse(args)
	get("/sessions")
}

func cmdSession(args []string) {
	fs := flag.NewFlagSet("session", flag.ExitOnError)
	commonFlags(fs)
	program := fs.String("program", "", "program/profile name (required)")
	fs.Parse(args)
	requireAll(fs, map[string]string{"program": *program})
	get("/sessions/" + *program)
}

// cmdStatus polls GET /sessions/{program}/status — safe to run repeatedly from another terminal
// while a long "jugaad task" call for the same program is still blocked, since it's an in-memory
// lookup on the daemon and never touches the browser. Only /task posts steps; /act and /login don't,
// so "active": false there just means no task has posted one recently, not that nothing is happening.
func cmdStatus(args []string) {
	fs := flag.NewFlagSet("status", flag.ExitOnError)
	commonFlags(fs)
	program := fs.String("program", "", "program/profile name (required)")
	fs.Parse(args)
	requireAll(fs, map[string]string{"program": *program})
	get("/sessions/" + *program + "/status")
}

func cmdStop(args []string) {
	fs := flag.NewFlagSet("stop", flag.ExitOnError)
	commonFlags(fs)
	program := fs.String("program", "", "program/profile name (required)")
	purge := fs.Bool("purge", false, "also delete the profile directory")
	fs.Parse(args)
	requireAll(fs, map[string]string{"program": *program})
	path := "/sessions/" + *program
	if *purge {
		path += "?purge=true"
	}
	del(path)
}

func requireAll(fs *flag.FlagSet, vals map[string]string) {
	var missing []string
	for name, v := range vals {
		if v == "" {
			missing = append(missing, "--"+name)
		}
	}
	if len(missing) > 0 {
		fail("missing required flag(s): %s", strings.Join(missing, ", "))
	}
}

func fail(format string, a ...interface{}) {
	fmt.Fprintf(os.Stderr, "jugaad: "+format+"\n", a...)
	os.Exit(1)
}

var httpClient = &http.Client{Timeout: 6 * time.Minute} // covers the daemon's own task timeout (5m)

func doRequest(method, path string, body interface{}) {
	url := strings.TrimRight(baseURL, "/") + path
	var reqBody io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			fail("encoding request: %v", err)
		}
		reqBody = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, url, reqBody)
	if err != nil {
		fail("building request: %v", err)
	}
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		fail("%v (is the daemon running at %s?)", err, baseURL)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		fail("reading response: %v", err)
	}
	printJSON(data)
	if resp.StatusCode >= 400 {
		os.Exit(1)
	}
}

func post(path string, body interface{}) { doRequest(http.MethodPost, path, body) }
func get(path string)                    { doRequest(http.MethodGet, path, nil) }
func del(path string)                    { doRequest(http.MethodDelete, path, nil) }

// printJSON pretty-prints when the response is JSON; falls back to raw text otherwise (plain-text
// error bodies happen on some non-2xx responses).
func printJSON(data []byte) {
	var v interface{}
	if err := json.Unmarshal(data, &v); err != nil {
		fmt.Println(string(data))
		return
	}
	pretty, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		fmt.Println(string(data))
		return
	}
	fmt.Println(string(pretty))
}
