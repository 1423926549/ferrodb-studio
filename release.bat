@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 20+ 后重试。
  pause
  exit /b 1
)

node scripts\release.mjs %*
set EXIT_CODE=%ERRORLEVEL%

echo.
if not "%EXIT_CODE%"=="0" (
  echo [发版未完成] 退出码: %EXIT_CODE%
) else (
  echo [完成] 窗口可关闭。
)
pause
exit /b %EXIT_CODE%
