rankcheck
=========

Checks where a website ranks on Google for each keyword in an Excel sheet. It needs Google Chrome, which must
already be installed. Nothing else is installed, and no administrator rights are needed.

FIRST TIME

1. Unblock the download. BEFORE extracting, right-click the zip file, choose Properties, tick "Unblock" at the
   bottom and press OK. This stops Windows from warning about the start file.

2. Extract the zip to a folder you can write to, for example Documents.

3. Open the extracted "rankcheck" folder and double-click "Start rankcheck".
   A minimised black window appears in the taskbar and the rankcheck window opens. Leave the black window alone;
   it only shows messages.

4. The "Setup check" screen runs. Every line should be green; a red line says how to fix it. It copies your rank
   checker extension from your own Chrome, which is not changed. If Google shows its cookie consent page, answer it
   there.

EVERY TIME

Double-click "Start rankcheck" and drop your Excel file onto the window. If Google shows a captcha, rankcheck waits
and asks you to solve it in the same window.

Closing the window does not stop a run. Double-click "Start rankcheck" again to get the window back, and press
"Quit" to stop everything.

rankcheck works only in its own window. If you ever see a page in a normal browser tab that says it "can't run
rankcheck", close that tab and double-click "Start rankcheck" again: that brings the real window forward.

WHERE RESULTS GO

Your own Excel file is never changed. Each run gets its own folder under Documents\rankcheck, containing:

  <your file name>.ranked.xlsx    a copy of your sheet with the rankings filled in
  screenshots\                    pictures of the results pages, as proof

If the filled copy is open in Excel, rankcheck cannot save it: close it and rankcheck saves by itself.

Settings and logs are kept in %LOCALAPPDATA%\rankcheck (paste that into the File Explorer address bar).

UPDATING

Extract the new zip and start it from its folder. Settings and results are kept. The old folder can be deleted.

The program in runtime\node.exe is Node.js (https://nodejs.org), under its own licence:
https://github.com/nodejs/node/blob/main/LICENSE
