@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install Node.js to launch the desktop window,
  echo or simply double-click index.html to use Rixu in your browser.
  pause
  exit /b 1
)
node launcher.js
if errorlevel 1 pause
exit /b 0
