@echo off
setlocal

set "BASE_DIR=%~dp0"
set "NODE_BIN="

if defined ORCA_GLASS_NODE (
  if exist "%ORCA_GLASS_NODE%" set "NODE_BIN=%ORCA_GLASS_NODE%"
)

if not defined NODE_BIN (
  for /f "delims=" %%I in ('where node.exe 2^>nul') do (
    if not defined NODE_BIN set "NODE_BIN=%%I"
  )
)

if not defined NODE_BIN if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_BIN if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_BIN=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_BIN if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles(x86)%\nodejs\node.exe"

if not defined NODE_BIN (
  echo orca-glass: node.exe not found. Install Node.js, add it to PATH, or set ORCA_GLASS_NODE. >&2
  exit /b 1
)

"%NODE_BIN%" "%BASE_DIR%launch.mjs" %*
exit /b %ERRORLEVEL%
