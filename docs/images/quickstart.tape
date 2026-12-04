# Terminal recording of the quickstart: docs/images/quickstart.gif.
# Re-record from the repository root after `npm ci && npm run build`, with nothing on port 8081:
#
#   vhs docs/images/quickstart.tape
#
# Needs vhs (https://github.com/charmbracelet/vhs), which brings ttyd and ffmpeg.

Output docs/images/quickstart.gif

Require node
Require curl

Set Shell bash
Set FontSize 15
Set Width 1180
Set Height 560
Set Padding 16
Set TypingSpeed 12ms
Set Framerate 12
Set PlaybackSpeed 1.0

Hide
Type "export PS1='$ ' KEY='Authorization: Bearer gk_demo_local_development_only' CT='content-type: application/json'" Enter
Type "export GATEWAY_URL=http://localhost:8081" Enter
Type "clear" Enter
Show

Type "# Start the gateway with the example config (mock provider, no keys)" Enter
Type "PORT=8081 GATEWAY_CONFIG=gateway.config.example.yaml npm start > gateway.log 2>&1 &" Enter
Sleep 2.5s
Type "curl -s localhost:8081/readyz; echo" Enter
Sleep 1s

Type "# A streamed completion, one SSE event per chunk (only the deltas and usage shown)" Enter
Type `curl -sN localhost:8081/v1/chat/completions -H "$KEY" -H "$CT" -d '{"model":"default","stream":true,"messages":[{"role":"user","content":"Hi"}]}' | grep --line-buffered -oE '"delta":[{][^}]*[}]|"usage":[{][^}]*[}]|[[]DONE[]]'` Enter
Sleep 2.5s

Type "# Masking: the mock echoes what it got (a placeholder); the gateway restores the address" Enter
Type `curl -s localhost:8081/v1/chat/completions -H "$KEY" -H "$CT" -d '{"model":"default","messages":[{"role":"user","content":"Reach me at jane.doe@example.com"}]}' | grep -oE '"content":"[^"]*"'` Enter
Sleep 3s

Type "clear" Enter
Type "# Tool calling: an agent loop on the SDK" Enter
Type "node examples/tool-calling/index.mjs" Enter
Sleep 4.5s

Hide
Type "kill %1; wait; rm -f gateway.log" Enter
Sleep 1s
