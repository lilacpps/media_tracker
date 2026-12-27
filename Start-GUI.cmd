@echo off
setlocal
node "%~dp0scripts\gui-launcher.mjs" %*
if errorlevel 1 (
  echo.
  echo MediaTracker could not start. See the message above.
  pause
  exit /b 1
)
