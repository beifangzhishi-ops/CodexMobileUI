@echo off
setlocal EnableExtensions
chcp 65001 >nul
cd /d "%~dp0"
node.exe scripts\login-dsh.mjs
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" pause
exit /b %RESULT%
