@echo off
title LocalDrop - Offline PC to Phone Transfer
color 0B
echo ========================================================
echo    LocalDrop - Offline PC to Android File Transfer
echo ========================================================
echo.

:: Check if Node.js is installed
where node >nul 2>nul
if %errorlevel% neq 0 (
    echo [ERROR] Node.js is not found on your system!
    echo Please install Node.js from https://nodejs.org/
    echo.
    pause
    exit /b
)

:: Launch the server and open the browser
echo [INFO] Starting LocalDrop server...
start "" "http://localhost:5050"
cd /d "%~dp0"
node server.js

pause
