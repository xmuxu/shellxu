@echo off
setlocal
set "ELECTRON_RUN_AS_NODE=1"
"%~dp0ShellXu.exe" "%~dp0resources\app.asar\dist-electron\agent.cjs" %*
exit /b %errorlevel%
