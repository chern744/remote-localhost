@echo off
setlocal
cd /d "%~dp0"
if not exist cloudflared.exe (
  echo.
  echo   cloudflared.exe is missing from %CD%
  echo   Download it from https://github.com/cloudflare/cloudflared/releases/latest
  echo   and save it next to this file.
  echo.
  exit /b 1
)
node scripts\cloudflare.js %*
