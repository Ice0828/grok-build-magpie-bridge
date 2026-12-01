@echo off
setlocal
set "PACKAGE_DIR=%~dp0"
set "CMD=%~1"
if "%CMD%"=="" set "CMD=setup"

where node >nul 2>nul
if %errorlevel%==0 (
  set "RUNTIME=node"
  goto :run
)

where bun >nul 2>nul
if %errorlevel%==0 (
  set "RUNTIME=bun"
  goto :run
)

echo Error: Neither node nor bun runtime was found. >&2
exit /b 1

:run
if /i "%CMD%"=="setup" (
  "%RUNTIME%" "%PACKAGE_DIR%install.js" setup
) else if /i "%CMD%"=="install" (
  "%RUNTIME%" "%PACKAGE_DIR%install.js" setup
) else if /i "%CMD%"=="status" (
  "%RUNTIME%" "%PACKAGE_DIR%install.js" status
) else if /i "%CMD%"=="doctor" (
  "%RUNTIME%" "%PACKAGE_DIR%install.js" doctor %2
) else if /i "%CMD%"=="uninstall" (
  "%RUNTIME%" "%PACKAGE_DIR%install.js" uninstall
) else if /i "%CMD%"=="remove" (
  "%RUNTIME%" "%PACKAGE_DIR%install.js" uninstall
) else (
  echo Usage: %~nx0 [setup^|status^|doctor^|uninstall]
  exit /b 1
)
