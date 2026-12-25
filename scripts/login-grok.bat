@echo off
chcp 65001 >nul
rem 如需本地代理，请提前在环境变量设置 HTTP_PROXY / HTTPS_PROXY，或取消下方注释：
rem set HTTP_PROXY=http://127.0.0.1:7890
rem set HTTPS_PROXY=http://127.0.0.1:7890
echo Please sign in with your xAI / SuperGrok account in the browser, then close this window.
grok.cmd login
pause
