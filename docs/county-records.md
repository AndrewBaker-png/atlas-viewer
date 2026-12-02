# Collect county records with Power Automate for desktop

Use this outline when you have a list of recording or instrument numbers and want to collect the corresponding PDFs for Atlas Viewer. It describes an attended Windows flow. Build it in Power Automate for desktop (PAD) and capture the controls on your county’s site. The outline is pseudocode and cannot be pasted into PAD as a working flow.

## Start with one record

Choose a record you can verify by hand. Search for it in Edge or Chrome, open the document, and save every page. Note where the portal displays the instrument number, document type and page count. If it offers an original PDF, prefer that download. If it only offers printing, select **All pages** and **Save as PDF**. A print copy may omit stamps or margins, so compare it with the viewer.

Use a portal that permits automated collection. Keep the browser and Excel open and stay available for sign-in, verification prompts and save dialogs.

## Set up the tracker

Create a worksheet named `Download tracker` with these headers. Format column A as **Text before entering numbers** so Excel preserves leading zeros. Use Boolean values in column B. This row is fictional.

| Instrument number | Downloaded |
| --- | --- |
| 000012345678 | FALSE |

Use one county per workbook and output folder. Set `DownloadFolder` to the final PDF folder and `TempFolder` to a staging subfolder. Keep both outside the repository. Start with `MaxDownloads = 1` and `TargetsReady = False`.

## Adapt the browser steps

Create a `Main` flow that calls a `DownloadRecords` subflow. Capture and test these UI elements in the browser you plan to use.

| Step | What to capture or check on your portal |
| --- | --- |
| Search | Search by instrument or recording number. Check whether the year and sequence use separate fields. |
| Match | Read the number from the result row. Open only a unique exact match. Preserve leading zeros and account for any documented separator format. |
| Identify | Read the document type beside its label. Check the page count when available. |
| Save | Capture the download button or the print, all-pages and save controls. Handle any new tab and the Windows Save As dialog. |
| Return | Find the control that restores the search form and clears the previous query. |

Wait for each expected control to appear. Prefer stable labels or element attributes over screen coordinates and result positions. Set `TargetsReady = True` after testing the captures.

## DownloadRecords outline

```text
Stop unless TargetsReady
Attach to the open Excel workbook and read the tracker with headers
Set SavedCount to 0

For each data row, keeping its Excel row number
    Skip TRUE rows and stop on an invalid status or blank instrument
    Stop when SavedCount reaches MaxDownloads
    Set CurrentStep before each browser or file action
    Search for the row's instrument and verify the unique result
    Read the type and build a filename-safe <type>_<instrument>.pdf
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
