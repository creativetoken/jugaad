@echo off
rem Pull latest and rebuild everything (extension, daemon, CLI). Run from the repo root.
rem Pass --restart to also restart an already-running daemon after the build.
setlocal
cd /d "%~dp0"

echo === jugaad: pulling latest ===
git pull
if errorlevel 1 goto :error

echo === jugaad: building extension ===
call npm install --silent
if errorlevel 1 goto :error
call npm run build
if errorlevel 1 goto :error

echo === jugaad: building daemon ===
pushd daemon
go build -o daemon.exe .
if errorlevel 1 (popd & goto :error)
popd

echo === jugaad: building CLI ===
pushd cmd\jugaad
go build -o jugaad.exe .
if errorlevel 1 (popd & goto :error)
popd

echo.
echo Build complete.
echo   - Reload the extension at chrome://extensions (dist\ may have changed).
echo   - Restart daemon.exe to run the new binary (pass --restart to do this automatically).

if "%~1"=="--restart" (
  echo === jugaad: restarting daemon ===
  taskkill /F /IM daemon.exe >nul 2>&1
  timeout /t 1 /nobreak >nul
  if exist daemon\run.bat (
    start "jugaad-daemon" /D daemon run.bat
    echo Daemon restarted via daemon\run.bat.
  ) else (
    echo No daemon\run.bat found ^(that's where LLM_*/BIND_ADDR/API_TOKEN would be set^).
    echo Restarting the bare binary instead - it will come up with defaults only.
    start "jugaad-daemon" /D daemon daemon.exe
    echo Daemon restarted.
  )
)

goto :end

:error
echo.
echo Build FAILED - see the error above.
pause
exit /b 1

:end
endlocal
pause
