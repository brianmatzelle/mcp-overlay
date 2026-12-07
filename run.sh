#!/bin/bash
# Run all services for Garvis XR + MCP overlay

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Colors
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

PIDS=()

# Show the Python servers' startup messages straight away, also when output goes to a file or pipe
export PYTHONUNBUFFERED=1

cleanup() {
    echo -e "\n${YELLOW}Shutting down...${NC}"
    for pid in "${PIDS[@]}"; do
        kill "$pid" 2>/dev/null || true
    done
    wait 2>/dev/null
    echo -e "${GREEN}All services stopped.${NC}"
    exit 0
}

trap cleanup SIGINT SIGTERM

echo -e "${GREEN}Starting MCP Overlay services...${NC}"

# 1. MTA MCP server (port 3001)
echo -e "${GREEN}[1/6] MTA MCP server on port 3001...${NC}"
cd "$SCRIPT_DIR/mcp-app-sandbox/mta-subway"
npm run dev &
PIDS+=($!)

# 2. Citibike MCP server (port 3002)
echo -e "${GREEN}[2/6] Citibike MCP server on port 3002...${NC}"
cd "$SCRIPT_DIR/mcp-app-sandbox/citibike"
npm run serve &
PIDS+=($!)

# 3. CrackStreams MCP server (port 3003)
echo -e "${GREEN}[3/6] CrackStreams MCP server on port 3003...${NC}"
cd "$SCRIPT_DIR/mcp-app-sandbox/crackstreams"
uv run uvicorn main:app --host 0.0.0.0 --port 3003 --reload &
PIDS+=($!)

# 4. Vision Research MCP server (port 3004)
echo -e "${GREEN}[4/6] Vision Research server on port 3004...${NC}"
cd "$SCRIPT_DIR/vision-research-server"
uv run uvicorn server:app --host 0.0.0.0 --port 3004 --reload &
PIDS+=($!)

# Garvis connects to the MCP servers once, at startup, and skips any that are not listening yet
# (their tools then stay missing until Garvis restarts). So wait for all four first.
wait_for_port() {
    for _ in $(seq 1 120); do
        (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && return 0
        sleep 0.5
    done
    echo -e "${YELLOW}Port $1 still not listening after 60s; Garvis will start without that server's tools.${NC}"
}
for port in 3001 3002 3003 3004; do
    wait_for_port "$port"
done

# 5. Garvis server (port 8000)
echo -e "${GREEN}[5/6] Garvis server on port 8000...${NC}"
cd "$SCRIPT_DIR/garvis/server"
uv run uvicorn main:app --host 0.0.0.0 --port 8000 --reload &
PIDS+=($!)

sleep 3

# 6. xr-mcp-app (port 5174)
echo -e "${GREEN}[6/6] XR MCP App on port 5174...${NC}"
cd "$SCRIPT_DIR/xr-mcp-app"
npm run dev &
PIDS+=($!)

echo ""
echo -e "${GREEN}All services running:${NC}"
echo -e "  MTA MCP server:          http://localhost:3001"
echo -e "  Citibike MCP server:     http://localhost:3002"
echo -e "  CrackStreams MCP server: http://localhost:3003"
echo -e "  Vision Research server:  http://localhost:3004"
echo -e "  Garvis server:           http://localhost:8000"
echo -e "  XR MCP App:              https://localhost:5174"
echo ""
echo -e "Press Ctrl+C to stop all services."

wait
