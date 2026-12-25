@echo off
chcp 65001 >nul
echo Please complete MiniMax OAuth login in the browser, then close this window.
mmx.cmd auth login --recommend --region=cn
pause
