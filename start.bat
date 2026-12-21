@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Agora needs Node.js 20 or newer: https://nodejs.org
  pause
  exit /b 1
)
if not exist node_modules (
  echo First run - installing the one dependency...
  call npm install --no-audit --no-fund
)
echo.
echo Agora will be at http://localhost:4310
echo Open /connect and give the prompt to your agent.
echo.
call npm start
pause
