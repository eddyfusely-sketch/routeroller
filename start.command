#!/bin/bash
# Double-click to start RouteRoller, then use it in Google Chrome.
cd "$(dirname "$0")"
PORT=8000
URL="http://localhost:$PORT/"
echo "RouteRoller is running at $URL  (close this window to stop it)"
( sleep 1; if [ -d "/Applications/Google Chrome.app" ]; then open -a "Google Chrome" "$URL"; else open "$URL"; fi ) &
exec ruby -run -e httpd . -p $PORT --bind-address=127.0.0.1
