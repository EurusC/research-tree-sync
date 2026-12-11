@echo off
rem Research Tree: double-click to start. Keep this window open while you work.
cd /d "%~dp0"
where py >nul 2>nul && (py -3 rt.py %* & goto :end)
where python >nul 2>nul && (python rt.py %* & goto :end)
echo Python 3 was not found. Install it from https://www.python.org/downloads/ and tick "Add python.exe to PATH".
:end
pause
