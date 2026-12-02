# Collect county records with Power Automate for desktop

Use this attended Windows starter to collect PDFs by recording or instrument number. It handles Excel and file checks. You operate the county website at the prompts or replace those prompts with browser actions.

## Install the starter

1. Download the [blank Excel tracker](download-tracker.xlsx) and the [PAD action text](DownloadRecords.txt) using **Download raw file** on GitHub. Save a working copy of the workbook outside the repository and open it in desktop Excel. Create an output folder with a subfolder named `staging`.
2. In Power Automate for desktop (PAD), create a desktop flow with Power Fx disabled. Open the text file in a plain-text editor, copy all lines and paste them into the actions pane of **Main**. The starter is a single block of designer actions. If PAD flags an action, resolve it in the designer before enabling downloads.
3. Set `WorkbookPath` to the full path of the open working copy and `DownloadFolder` to the output folder. Leave `TargetsReady = False` for the first run. Expect a setup message and zero saves.
4. Review the five **ADAPT** comments below. Enter one instrument and Boolean `FALSE` on row 2, save Excel, then enable `TargetsReady`. Keep `MaxDownloads = 1`. Switch between PAD and the browser as prompted. Cancel stops the run.

The starter uses `Record_<instrument>.pdf`. It checks the document type during manual review. To put the type in the filename, move name construction and both collision checks after the result match and sanitize the type first.

## Start with one record

Choose a record you can verify by hand. Search for it in Edge or Chrome, open the document, and save every page. Note where the portal displays the instrument number, document type and page count. If it offers an original PDF, prefer that download. If it only offers printing, select **All pages** and **Save as PDF**. A print copy may omit stamps or margins, so compare it with the viewer.

Use a portal that permits automated collection. Keep the browser and Excel open and stay available for sign-in, verification prompts and save dialogs.

## Set up the tracker

The `Download tracker` sheet has 1,000 blank entry rows. Column A uses Text to preserve leading zeros. Type `FALSE` directly in column B for each pending record. Entirely empty rows are skipped. Paste identifiers as values and check them against the source. Extend the formatting and validation before using rows beyond 1001. This example is fictional.

| Instrument number | Downloaded |
| --- | --- |
| 000012345678 | FALSE |

Use one county per workbook and output folder. Set `DownloadFolder` to the final PDF folder and `TempFolder` to a staging subfolder. Keep both outside the repository. Start with `MaxDownloads = 1` and `TargetsReady = False`.

## Adapt the browser steps

To automate a prompt, replace its message **and the following Choice check** with the corresponding browser actions. Stop on a timeout or mismatch. Keep the separate **Verify PDF** confirmation, tracker recheck and file checks.

| Step | What to capture or check on your portal |
| --- | --- |
| ADAPT 1 Format | The starter accepts 1–64 letters, digits or hyphens, starting with a letter or digit. If the portal uses other separators, keep the original search value and build a separate filename-safe value. |
| ADAPT 2 Search | Attach to your browser, open the county search page, enter `Instrument` and submit. Split year and sequence only if required. |
| ADAPT 3 Match and identify | Require one exact text match, including leading zeros. Read the document type and page count. Stop on zero or multiple matches. |
| ADAPT 4 Save | Download or print every page to the exact `Pending` path. Capture any new tab and Save As dialog. |
| ADAPT 5 Return | Restore and clear the search form after Excel has saved the completed row. |

Wait for each expected control to appear. Prefer stable labels or element attributes over screen coordinates and result positions. Set `TargetsReady = True` after testing the captures.

## DownloadRecords outline

```text
Stop unless TargetsReady
Attach to the open Excel workbook and read the tracker with headers
Set SavedCount to 0

For each data row, keeping its Excel row number
    Skip empty rows and TRUE rows. Stop on an incomplete or invalid row
    Stop when SavedCount reaches MaxDownloads
    Set CurrentStep before each browser or file action
    Search for the row's instrument and verify the unique result
    Check the type and use Record_<instrument>.pdf
    Save all pages to a fresh path in TempFolder
    Wait up to 120 seconds for a nonempty file with 3 stable size checks
    Verify the PDF opens and the record and page count match
    Re-read the Excel row and confirm the same instrument and FALSE status
    Pause if the final filename already exists
    Move the PDF to DownloadFolder and verify the destination size
    Write TRUE to column B, save Excel, then increment SavedCount
    Return to the search form
End

Report SavedCount and the last completed step
```

File size alone cannot distinguish a complete record from a saved error page. On the first run, open the PDF and inspect the first and last pages. Run the flow again to confirm that it skips the completed row before increasing the batch limit.

## Resume after a pause

- **Missing control or verification prompt.** Check `CurrentStep`, resolve any CAPTCHA or sign-in manually, and restore the expected page. Retry the same instrument or stop.
- **Ambiguous result, incomplete file or changed row.** Leave the row pending and investigate. Avoid sorting or editing the tracker during a run.
- **File exists or Excel failed to save.** Compare the PDF with the tracker before retrying. The original flow replaced exact-name files. This starter pauses for review because moving a file and saving Excel are separate operations.
- **Return to search failed.** Check column B first. The PDF and workbook may already be saved.

## Import into Atlas Viewer

`Downloaded = TRUE` means the PDF was saved locally. To add it to Atlas, choose **Import → Preview PDF**. Atlas reads embedded text and uses local English OCR for scanned pages. Compare the county, recording number and document type with the PDF, review parcel candidates under **Attribute evidence**, then select **Import document**. Search for the recording number to verify the saved record.

[Atlas Viewer installation and OCR guide](../README.md#reading-government-records)
