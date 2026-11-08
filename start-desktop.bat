@echo off
title LOCAL BENCH - Desktop Workbench
cd /d "%~dp0"

rem Some Electron-based IDE terminals inject this; it would suppress the desktop window.
set "ELECTRON_RUN_AS_NODE="

if not exist "node_modules\electron\dist\electron.exe" (
  echo [1/2] First run: installing the desktop runtime, please wait...
  set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo.
    echo Install failed. Please run  npm install  manually and check your network.
    pause
    exit /b 1
  )
)

echo [2/2] Starting LOCAL BENCH desktop window...
call npm run start
if errorlevel 1 (
  echo.
  echo Start failed. See the error message above.
  pause
)
