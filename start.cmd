@echo off
setlocal
cd /d "%~dp0"
node bin\desktop-entry.cjs --required
if errorlevel 1 (
  pause
  exit /b 1
)
start "" "desktop-wpf\Super Codex.exe" %*
