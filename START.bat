@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Pinterest Automation Pro (Port 3040)

echo.
echo ========================================
echo   Pinterest Automation PRO v5.0
echo   Port: 3040
echo ========================================
echo.

:: Check Node.js
node --version >nul 2>&1
if errorlevel 1 (
    echo ERROR: Node.js 20 or newer is required.
    echo Download it from https://nodejs.org
    pause
    exit /b 1
)

:: Free port 3040 (including any child Chromium processes) before starting
echo [*] Checking port 3040...
for /f "tokens=5" %%a in ('netstat -ano 2^>nul ^| findstr ":3040 " ^| findstr "LISTENING"') do (
    taskkill /f /t /pid %%a >nul 2>&1
    echo [*] Cleared old server process on port 3040 ^(PID %%a^)
)

:: Install dependencies when needed
if not exist "node_modules\playwright" (
    echo [1/2] Installing dependencies...
    call npm install
    if errorlevel 1 goto :failed
)

:: Ensure Playwright Chromium browser is installed
node -e "const fs=require('fs');const {chromium}=require('playwright');process.exit(fs.existsSync(chromium.executablePath())?0:1)"
if errorlevel 1 (
    echo [2/2] Installing the Chromium browser...
    call node node_modules\playwright\cli.js install chromium
    if errorlevel 1 goto :failed
)

:: Open dashboard automatically as soon as port 3040 responds
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for ($i=0; $i -lt 40; $i++) { Start-Sleep -Milliseconds 400; try { $r = Invoke-WebRequest -Uri 'http://127.0.0.1:3040/api/warmup-status' -UseBasicParsing -TimeoutSec 1 -ErrorAction Stop; if ($r.StatusCode -eq 200) { Start-Process 'http://127.0.0.1:3040'; break } } catch {} }"

echo.
echo [OK] Dashboard will open automatically at http://127.0.0.1:3040
echo Keep this window open. Press Ctrl+C to stop the tool.
echo.

:START_SERVER
node src\server.js
if %ERRORLEVEL% EQU 0 (
    exit /b 0
)
echo.
echo [WARN] Server exited with code %ERRORLEVEL%. Restarting in 2 seconds...
timeout /t 2 /nobreak >nul
goto :START_SERVER

:failed
echo.
echo The tool could not start. Read the error above, then press any key.
pause >nul
exit /b 1
