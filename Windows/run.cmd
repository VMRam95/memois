@echo off
powershell.exe -NoProfile -File "%~dp0setup.ps1"
if errorlevel 1 exit /b 1
"%~dp0.venv\Scripts\python.exe" "%~dp0app.py" %*
