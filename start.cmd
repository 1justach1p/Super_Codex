@echo off
rem Super Codex - double-click to start.
rem  * Electron installed  -> opens the desktop window; this console closes at once.
rem  * otherwise           -> runs the server in a minimised console and opens an
rem                           Edge/Chrome app window; closing the app window stops both.
setlocal
cd /d "%~dp0"
set "ELECTRON_RUN_AS_NODE="
set "ELECTRON=%~dp0node_modules\electron\dist\electron.exe"

if exist "%ELECTRON%" (
  start "" "%ELECTRON%" "%~dp0desktop"
  exit /b 0
)

rem The UTF-8 message is in a subroutine: cmd decodes a whole if-block with the code page of
rem that moment before running any of it, so a chcp inside the block comes too late for text
rem in the same block. Lines after a label are read when the call reaches them.
where node >nul 2>nul
if errorlevel 1 (
  chcp 65001 >nul
  call :no_node
  pause
  exit /b 1
)

rem The server lives in this minimised window; it stays open (paused) if something goes wrong.
start "Super Codex" /min cmd /c "node bin\super-codex.mjs --app || pause"
exit /b 0

:no_node
echo Node.js 22.18+ is required: https://nodejs.org/
echo Node.js 22.18+ est requis : https://nodejs.org/
echo 需要 Node.js 22.18 或更高版本：https://nodejs.org/
exit /b 0
