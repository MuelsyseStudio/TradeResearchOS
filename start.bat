@echo off
chcp 65001 >nul
setlocal EnableExtensions
cd /d "%~dp0"
title TradeResearchOS

set "FORCE_REINSTALL="
set "FORCE_REBUILD="
for %%A in (%*) do (
  if /i "%%~A"=="--reinstall" set "FORCE_REINSTALL=1"
  if /i "%%~A"=="--rebuild" set "FORCE_REBUILD=1"
)

echo ============================================================
echo   TradeResearchOS - Local Research Workbench Launcher
echo ============================================================
echo.

where node >nul 2>&1 || goto :no_node

node -e "const v=process.versions.node.split('.').map(Number);process.exit((v[0]>22||(v[0]===22&&v[1]>=13))?0:1)" || goto :old_node

set "PROBE_PORT=3721"
for /f "usebackq delims=" %%P in (`node --env-file-if-exists=.env -e "const n=Number(process.env.PORT);process.stdout.write(String(Number.isInteger(n)?(Math.min(65535,Math.max(1,n))===n?n:3721):3721))" 2^>nul`) do (
  set "PROBE_PORT=%%P"
)

node -e "fetch('http://127.0.0.1:'+process.argv[1]+'/api/health',{signal:AbortSignal.timeout(1000)}).then(function(r){return r.ok?r.text():''}).then(function(t){process.exit(t.includes('buildInfo')?0:1)}).catch(function(){process.exit(1)})" "%PROBE_PORT%" && goto :already_running

set "NEED_INSTALL="
if defined FORCE_REINSTALL set "NEED_INSTALL=1"
if not exist "node_modules\vite\bin\vite.js" set "NEED_INSTALL=1"
if not exist "node_modules\react\package.json" set "NEED_INSTALL=1"

if defined NEED_INSTALL goto :do_install
goto :check_build

:do_install
echo [1/3] Installing dependencies (first run may take 1-2 minutes)...
if exist "package-lock.json" (
  call npm.cmd ci --no-audit --no-fund && goto :check_build
  echo [Info] npm ci did not complete, retrying with npm install...
)
call npm.cmd install --no-audit --no-fund || goto :install_fail

:check_build
set "NEED_BUILD="
if defined FORCE_REBUILD set "NEED_BUILD=1"
if not exist "dist\index.html" set "NEED_BUILD=1"

if defined NEED_BUILD goto :do_build
goto :start_server

:do_build
echo [2/3] Building frontend bundle...
call npm.cmd run build || goto :build_fail

:start_server
echo [3/3] Starting local server at http://127.0.0.1:%PROBE_PORT% ...
echo       Leave this window open while using the app.
echo       Press Ctrl+C or close this window to stop.
echo.

if "%SRW_NO_OPEN%"=="" (
  start "" /b powershell -NoProfile -WindowStyle Hidden -Command "$u='http://127.0.0.1:%PROBE_PORT%'; for($i=0;$i -lt 45;$i++){ try{ $r=Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 ($u+'/api/health'); if($r.StatusCode -eq 200 -and $r.Content -match 'buildInfo'){ Start-Process $u; break } } catch{}; Start-Sleep -Seconds 1 }"
)

node --env-file-if-exists=.env server\index.cjs
set "SERVER_EXIT=%ERRORLEVEL%"
if not "%SERVER_EXIT%"=="0" (
  echo.
  echo [Error] Server exited with code %SERVER_EXIT%.
  if "%SRW_NO_PAUSE%"=="" pause
  exit /b %SERVER_EXIT%
)
if "%SRW_NO_PAUSE%"=="" pause
exit /b 0

:already_running
echo TradeResearchOS is already running at http://127.0.0.1:%PROBE_PORT%
if "%SRW_NO_OPEN%"=="" (
  echo Opening browser...
  start "" "http://127.0.0.1:%PROBE_PORT%"
)
exit /b 0

:no_node
echo [Error] Node.js was not found on this computer.
echo         Please install Node.js 22.13 or newer (22 LTS / 24 LTS) from:
echo         https://nodejs.org/
echo         Then double-click start.bat again.
echo.
goto :fail

:old_node
set "NODE_VER=unknown"
for /f "delims=" %%V in ('node -v 2^>nul') do set "NODE_VER=%%V"
echo [Error] Node.js 22.13 or newer is required (found %NODE_VER%).
echo         Please update Node.js from: https://nodejs.org/
echo.
goto :fail

:install_fail
echo [Error] Failed to install dependencies. Please check your network and Node.js/npm setup.
echo.
goto :fail

:build_fail
echo [Error] Frontend build failed. Check the output above for details.
echo.
goto :fail

:fail
if "%SRW_NO_PAUSE%"=="" pause
exit /b 1
