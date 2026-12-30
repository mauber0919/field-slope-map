@echo off
rem Opens the field map on this PC. Keep this window open while using the map.
start "" http://localhost:8765/
python -m http.server 8765 --bind 127.0.0.1 --directory "%~dp0docs"
