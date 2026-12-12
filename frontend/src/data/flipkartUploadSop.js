// Flipkart data-upload SOP, transcribed from the operator workbook
// "Sop of data upload flipkart" (sheets: Order, Return, Payment).
// Spelling lightly cleaned; step order, tools and notes are the workbook's.
// Each step also carries newcomer detail/watchOut guidance and a Hindi (hi)
// variant; SOP_UI_STRINGS holds the page-level EN/HI labels. New marketplaces
// append their own SOP object of this shape to SOP_MARKETPLACES in the page.
export const FLIPKART_UPLOAD_SOP = {
  "marketplace": "flipkart",
  "label": "Flipkart",
  "flows": [
    {
      "key": "orders",
      "label": "Order Data Upload",
      "dataset": "orders",
      "datasetLabel": "Sale Orders",
      "portalPath": [
        "Flipkart Seller Hub",
        "Reports",
        "Report Center",
        "Request New Reports",
        "Sales Reports"
      ],
      "steps": [
        {
          "step": "Go to Flipkart Seller Hub",
          "tool": "Flipkart Website",
          "note": "Take the amount from the \"Before Discount Amount\" column.",
          "detail": "Open Flipkart Seller Hub at seller.flipkart.com and sign in. The workbook note on this step says the amount to take from the report is the Before Discount Amount column.",
          "watchOut": "Use the Before Discount Amount column for the amount, not the amount after discount.",
          "hi": {
            "step": "Flipkart Seller Hub पर जाएँ",
            "note": "\"Before Discount Amount\" कॉलम से राशि लें।",
            "extra": ""
          }
        },
        {
          "step": "Downloading report",
          "tool": "Flipkart Website",
          "note": "For Selling Channel, Category and Brand columns, pick data from the Google Sheet dataset using VLOOKUP / INDEX-MATCH.",
          "extra": "My Listing",
          "detail": "Download the report from Flipkart, using the My Listing file named in the workbook. For Selling Channel, Category and Brand, take the values from the Google Sheet dataset with VLOOKUP or INDEX-MATCH.",
          "watchOut": "Do not guess Selling Channel, Category or Brand. Look each one up in the Google Sheet dataset.",
          "hi": {
            "step": "रिपोर्ट डाउनलोड करें",
            "note": "Selling Channel, Category और Brand कॉलम के लिए, Google Sheet डेटासेट से VLOOKUP / INDEX-MATCH का उपयोग करके डेटा लें।",
            "extra": "My Listing"
          }
        },
        {
          "step": "Report Center",
          "tool": "Flipkart Website",
          "note": "A monthly download may include records outside the period — keep only the records being uploaded and delete the rest from the file before upload.",
          "extra": "Downloads",
          "detail": "In Report Center, open Downloads and find the report you just downloaded. A monthly download can include records outside the period, so keep only the records for this upload and delete the rest from the file.",
          "watchOut": "Uploading the extra out-of-period records loads data for the wrong month.",
          "hi": {
            "step": "Report Center",
            "note": "महीने की डाउनलोड में अवधि के बाहर के रिकॉर्ड भी आ सकते हैं — केवल अपलोड किए जाने वाले रिकॉर्ड रखें और अपलोड से पहले बाकी रिकॉर्ड फ़ाइल से हटा दें।",
            "extra": "Downloads"
          }
        },
        {
          "step": "Request New Reports",
          "tool": "Flipkart Website",
          "extra": "Download listing file",
          "detail": "Choose Request New Reports in Report Center. The workbook extra for this step is Download listing file, so save that listing file as well for the master updates below.",
          "watchOut": "Do not skip the listing file. Later steps need it to add records that are not in the master.",
          "hi": {
            "step": "नई रिपोर्ट्स का अनुरोध करें",
            "note": "",
            "extra": "लिस्टिंग फ़ाइल डाउनलोड करें"
          }
        },
        {
          "step": "Tax Reports",
          "tool": "Flipkart Website",
          "extra": "Records not in the master: add them to the master using VLOOKUP from the new listing file.",
          "detail": "The workbook next step is named Tax Reports. Check whether records in the new file are already in the master, and add any missing record to the master using VLOOKUP from the new listing file.",
          "watchOut": "A record left out of the master cannot be matched cleanly in the later lookup steps.",
          "hi": {
            "step": "टैक्स रिपोर्ट्स",
            "note": "",
            "extra": "मास्टर में नहीं मौजूद रिकॉर्ड: नई लिस्टिंग फ़ाइल से VLOOKUP का उपयोग करके उन्हें मास्टर में जोड़ें।"
          }
        },
        {
          "step": "Sales Reports",
          "tool": "Flipkart Website",
          "detail": "Choose Sales Reports, the report type named at the end of this flow portal path. Request the sales or orders report for the period you are uploading.",
          "watchOut": "Choosing a different report type downloads the wrong file for the orders upload.",
          "hi": {
            "step": "सेल्स रिपोर्ट्स",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Select date range (monthly, weekly)",
          "tool": "Flipkart Website",
          "detail": "Select the date range for this upload, monthly or weekly as the workbook says. The dates you pick decide which order records come into the file.",
          "watchOut": "Wrong dates bring in the wrong records, including records outside the month being uploaded.",
          "hi": {
            "step": "दिनांक सीमा चुनें (महीनेवार, साप्ताहिक)",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Remove double quotes from SKU and FSN columns",
          "tool": "Excel",
          "detail": "In Excel, remove the double quote marks from the SKU and FSN columns. After this cleanup the values should be plain SKU and FSN text with no quote characters.",
          "watchOut": "Leftover quotes stop SKU and FSN values matching the clean values used later.",
          "hi": {
            "step": "SKU और FSN कॉलम से डबल कोट्स हटाएँ",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Remove 'Sku :' from the SKU column",
          "tool": "Excel",
          "detail": "In the SKU column, remove the text Sku : from the start of the values. Only the clean SKU value should remain.",
          "watchOut": "If Sku : is left in place, the SKU will not match the same SKU cleaned on other rows or sheets.",
          "hi": {
            "step": "SKU कॉलम से 'Sku :' हटाएँ",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Remove unnecessary zeros and colon",
          "tool": "Excel",
          "detail": "Remove unnecessary zeros and colon characters flagged by the workbook. Clean the affected values so the same item is written the same way everywhere.",
          "watchOut": "Extra zeros or colons make the same SKU or FSN look like a different value in lookups.",
          "hi": {
            "step": "अनावश्यक ज़ीरो और कोलन हटाएँ",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Correct the date format of the Order Date column",
          "tool": "Excel",
          "detail": "Correct the date format of the Order Date column in Excel. Every order date should be in one consistent date format before upload.",
          "watchOut": "Mixed or text dates can be misread, so check the whole column uses one date format.",
          "hi": {
            "step": "Order Date कॉलम का दिनांक फ़ॉर्मेट ठीक करें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Download template from ReconCentral app",
          "tool": "ReconCentral",
          "detail": "Download the template from ReconCentral before filling the file. On UploadPage.jsx the orders dataset has a Download template (with 2-3 sample rows) button.",
          "watchOut": "Do not upload the portal file as it is. Fill the ReconCentral template, which shows the expected fields.",
          "hi": {
            "step": "ReconCentral ऐप से टेम्पलेट डाउनलोड करें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Fill information in the template as per field",
          "tool": "Excel",
          "detail": "Fill the downloaded template column by column from your cleaned report values. Match each value to the template field named in its header.",
          "watchOut": "A value pasted into the wrong column uploads under the wrong field, so check headers row by row.",
          "hi": {
            "step": "फ़ील्ड के अनुसार टेम्पलेट में जानकारी भरें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "VLOOKUP selling channel data using Category",
          "tool": "Excel",
          "detail": "Use VLOOKUP by Category to bring in the selling channel data. This repeats the workbook instruction to take Selling Channel from the Google Sheet dataset.",
          "watchOut": "Do not type the selling channel from memory. Unmatched categories need checking, not guessing.",
          "hi": {
            "step": "Category का उपयोग करके Selling Channel डेटा VLOOKUP से भरें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Select \"Shopsy\" in the filter and write \"shopsy\" in the Selling Channel column",
          "tool": "Excel",
          "detail": "Filter for Shopsy records and, for those rows, write shopsy in the Selling Channel column, exactly as the workbook writes it.",
          "watchOut": "Writing the wrong word for Shopsy rows puts Shopsy orders in the wrong selling channel.",
          "hi": {
            "step": "फ़िल्टर में \"Shopsy\" चुनें और Selling Channel कॉलम में \"shopsy\" लिखें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Where Selling Channel is not Shopsy, write \"Flipkart\" for all records",
          "tool": "Excel",
          "detail": "For every record where Selling Channel is not Shopsy, write Flipkart in the Selling Channel column. This covers all the remaining rows in the file.",
          "watchOut": "Leaving the column blank, or marking a Flipkart row as shopsy, mixes the two channels.",
          "hi": {
            "step": "जहाँ Selling Channel Shopsy नहीं है, वहाँ सभी रिकॉर्ड के लिए \"Flipkart\" लिखें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "VLOOKUP warehouse city from Warehouse ID",
          "tool": "Excel",
          "detail": "Use VLOOKUP on Warehouse ID to bring in the warehouse city for each row. The city comes from the lookup, keyed by the Warehouse ID already in the file.",
          "watchOut": "Do not leave the warehouse city blank or type it by guesswork. Check IDs that return no city.",
          "hi": {
            "step": "Warehouse ID से Warehouse City VLOOKUP से भरें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Go to ReconCentral app → Data & Setup",
          "tool": "ReconCentral",
          "detail": "Go to the ReconCentral app and open Data and Setup, then Uploads. UploadPage.jsx is the Upload Data page, with Step 1 Select Dataset Type at the top.",
          "watchOut": "Use the Uploads page for this file. Other pages link there instead of uploading marketplace files themselves.",
          "hi": {
            "step": "ReconCentral ऐप → Data & Setup पर जाएँ",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Upload",
          "tool": "ReconCentral",
          "detail": "Open the Upload step on the Uploads page. You should see the marketplace buttons, the dataset choices, and the file drop area.",
          "watchOut": "If the marketplace or dataset is already wrong here, stop and fix the selection before dropping the file.",
          "hi": {
            "step": "अपलोड करें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Flipkart",
          "tool": "ReconCentral",
          "detail": "Click Flipkart among the marketplace buttons. UploadPage.jsx lists this button with the label Flipkart.",
          "watchOut": "Selecting another marketplace changes the dataset list and sends the file to the wrong place.",
          "hi": {
            "step": "Flipkart",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Sale Orders",
          "tool": "ReconCentral",
          "detail": "Choose the orders dataset. The workbook calls it Sale Orders, and the button on UploadPage.jsx reads Sales / Orders.",
          "watchOut": "Choosing Returns or a settlement dataset loads this orders file as the wrong kind of data.",
          "hi": {
            "step": "सेल ऑर्डर्स",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Upload",
          "tool": "ReconCentral",
          "detail": "Drop the cleaned template file into the Drag and Drop your file here area, or click to browse. For orders, UploadPage.jsx starts the upload automatically after you drop the file.",
          "watchOut": "Check the Already uploaded banner if it appears, and make sure you dropped the cleaned template file, not the raw portal download.",
          "hi": {
            "step": "अपलोड करें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Done",
          "tool": "ReconCentral",
          "detail": "Wait for the upload result instead of starting again. Orders uploads show processing, then a result or an error with a Try again option.",
          "watchOut": "Do not upload the same file again while it is still processing. Wait for the result first.",
          "hi": {
            "step": "हो गया",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Mention the upload month in Remarks",
          "tool": "ReconCentral",
          "detail": "After a successful upload, mention the upload month in Remarks and save it. UploadPage.jsx shows the remark box with the example March 2026 orders batch.",
          "watchOut": "Skipping the month remark makes this batch hard to tell apart from the next month upload in history.",
          "hi": {
            "step": "Remarks में अपलोड का महीना लिखें",
            "note": "",
            "extra": ""
          }
        }
      ],
      "labelHi": "ऑर्डर डेटा अपलोड",
      "portalPathHi": [
        "Flipkart Seller Hub",
        "रिपोर्ट्स",
        "Report Center",
        "नई रिपोर्ट्स का अनुरोध करें",
        "सेल्स रिपोर्ट्स"
      ]
    },
    {
      "key": "returns",
      "label": "Return Data Upload",
      "dataset": "returns",
      "datasetLabel": "Returns",
      "portalPath": [
        "Flipkart Seller Hub",
        "Reports",
        "Report Center",
        "Request New Report",
        "Fulfillment Report",
        "Return"
      ],
      "steps": [
        {
          "step": "Go to Flipkart Seller Hub",
          "tool": "Flipkart Website",
          "detail": "Open Flipkart Seller Hub at seller.flipkart.com and sign in. Desktop code uses this same address as the Flipkart manual login URL in portalSession.js.",
          "watchOut": "Make sure you are signed in and on the seller dashboard before looking for Reports.",
          "hi": {
            "step": "Flipkart Seller Hub पर जाएँ",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Reports",
          "tool": "Flipkart Website",
          "detail": "Open Reports in Seller Hub. This is the second stop on the workbook portal path for returns.",
          "watchOut": "Do not request the report from a dashboard shortcut. Follow the Reports path so you land in Report Center.",
          "hi": {
            "step": "रिपोर्ट्स",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Report Center",
          "tool": "Flipkart Website",
          "detail": "Open Report Center, where requested reports are managed and downloaded. The returns portal path continues from here to Request New Report.",
          "watchOut": "Opening Downloads alone is not enough. You need a newly requested Return report for the month.",
          "hi": {
            "step": "Report Center",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Request New Report",
          "tool": "Flipkart Website",
          "detail": "Choose Request New Report in Report Center. This flow uses the singular wording, unlike the orders flow.",
          "watchOut": "If the portal wording differs, stop and check you are still requesting a new report, not downloading an old one.",
          "hi": {
            "step": "नई रिपोर्ट का अनुरोध करें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Fulfillment Report",
          "tool": "Flipkart Website",
          "detail": "Choose Fulfillment Report. The workbook portal path places the Return option under Fulfillment Report.",
          "watchOut": "Choosing another report family downloads a file that is not the returns file for this upload.",
          "hi": {
            "step": "फ़ुलफ़िलमेंट रिपोर्ट",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Return",
          "tool": "Flipkart Website",
          "detail": "Select Return, the form of the Fulfillment Report named in the workbook. This is the report type you will submit next.",
          "watchOut": "Sales or orders report types will not give you the return records this upload needs.",
          "hi": {
            "step": "रिटर्न",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Select month",
          "tool": "Flipkart Website",
          "detail": "Select the month you are uploading returns for. The month you pick decides which return records the report contains.",
          "watchOut": "The wrong month loads returns for the wrong period, so read the month back before submitting.",
          "hi": {
            "step": "महीना चुनें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Submit",
          "tool": "Flipkart Website",
          "detail": "Submit the request for that month. After submitting, the report becomes the one to download in the next step.",
          "watchOut": "Do not download an older report from the list by mistake. Submit first, then download the new report.",
          "hi": {
            "step": "सबमिट करें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Download report",
          "tool": "Flipkart Website",
          "detail": "Download the Return report you just submitted. Save the file in a place you can find again for the ReconCentral upload below.",
          "watchOut": "Check the downloaded file is the Return report for the month you selected, not an orders file.",
          "hi": {
            "step": "रिपोर्ट डाउनलोड करें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Upload the downloaded file in the ReconCentral app",
          "tool": "ReconCentral",
          "detail": "The workbook lists uploading the downloaded file into ReconCentral here, before the navigation steps that follow. Keep the file ready for the Upload step below.",
          "watchOut": "This step appears too early in the workbook order. Do not try to upload before the Go to ReconCentral steps below.",
          "hi": {
            "step": "डाउनलोड की गई फ़ाइल ReconCentral ऐप में अपलोड करें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Go to ReconCentral",
          "tool": "ReconCentral",
          "detail": "Go to ReconCentral in your browser. You will upload the downloaded returns file through its Uploads page.",
          "watchOut": "Use the signed-in ReconCentral app you normally upload to, not a different page or report.",
          "hi": {
            "step": "ReconCentral पर जाएँ",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Data & Setup",
          "tool": "ReconCentral",
          "detail": "Open Data and Setup, then Uploads. UploadPage.jsx is titled Upload Data and starts with Select Dataset Type.",
          "watchOut": "The Data and Setup wording is not printed on UploadPage.jsx itself, so follow the app navigation to Uploads.",
          "hi": {
            "step": "Data & Setup",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Flipkart",
          "tool": "ReconCentral",
          "detail": "Click Flipkart among the marketplace buttons on the Uploads page. UploadPage.jsx lists this button with the label Flipkart.",
          "watchOut": "Selecting another marketplace changes the dataset choices and uploads the file to the wrong marketplace.",
          "hi": {
            "step": "Flipkart",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Choose file type: Return",
          "tool": "ReconCentral",
          "detail": "Choose the returns file type. The workbook step says Return, and the dataset button on UploadPage.jsx reads Returns.",
          "watchOut": "Choosing Sales / Orders loads the returns file as orders, so pick the Returns dataset.",
          "hi": {
            "step": "फ़ाइल का प्रकार चुनें: Return (रिटर्न)",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Upload",
          "tool": "ReconCentral",
          "detail": "Drop the downloaded returns file into the drop area, or click to browse for it. For returns, UploadPage.jsx starts the upload automatically after the drop.",
          "watchOut": "Check the Already uploaded banner if it appears, and confirm it is this month Return file before dropping it.",
          "hi": {
            "step": "अपलोड करें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Done",
          "tool": "ReconCentral",
          "detail": "Wait for the upload to finish and show its result. An error stays on screen with a Try again option if the file is rejected.",
          "watchOut": "Do not drop the same file twice. Wait for the result, then check any error message before retrying.",
          "hi": {
            "step": "हो गया",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Mention the upload month in Remarks",
          "tool": "ReconCentral",
          "detail": "After a successful upload, mention the upload month in Remarks and save it. UploadPage.jsx shows this remark box after a successful upload.",
          "watchOut": "Without the month in Remarks, later return batches for different months are hard to tell apart.",
          "hi": {
            "step": "Remarks में अपलोड का महीना लिखें",
            "note": "",
            "extra": ""
          }
        }
      ],
      "labelHi": "रिटर्न डेटा अपलोड",
      "portalPathHi": [
        "Flipkart Seller Hub",
        "रिपोर्ट्स",
        "Report Center",
        "नई रिपोर्ट का अनुरोध करें",
        "फ़ुलफ़िलमेंट रिपोर्ट",
        "रिटर्न"
      ]
    },
    {
      "key": "payment",
      "label": "Payment Data Upload",
      "dataset": "fk-settlement",
      "datasetLabel": "FK Settlement Reports",
      "portalPath": [
        "Flipkart Seller Hub",
        "Reports",
        "Report Center",
        "Request New Report",
        "Settled Transactions"
      ],
      "steps": [
        {
          "step": "Go to Flipkart Seller Hub",
          "tool": "Flipkart Website",
          "detail": "Open Flipkart Seller Hub at seller.flipkart.com and sign in. Desktop code uses this same address as the Flipkart manual login URL in portalSession.js.",
          "watchOut": "Make sure you are signed in and on the seller dashboard before looking for Reports.",
          "hi": {
            "step": "Flipkart Seller Hub पर जाएँ",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Reports",
          "tool": "Flipkart Website",
          "detail": "Open Reports in Seller Hub. This is the second stop on the workbook portal path for payment data.",
          "watchOut": "Do not request the report from a dashboard shortcut. Follow the Reports path so you land in Report Center.",
          "hi": {
            "step": "रिपोर्ट्स",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Report Center",
          "tool": "Flipkart Website",
          "detail": "Open Report Center, where requested reports are managed and downloaded. The payment portal path continues from here to Request New Report.",
          "watchOut": "You need a newly requested Settled Transactions report, not just any old download in the list.",
          "hi": {
            "step": "Report Center",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Request New Report",
          "tool": "Flipkart Website",
          "detail": "Choose Request New Report in Report Center. This flow uses the singular wording, unlike the orders flow.",
          "watchOut": "If the portal wording differs, stop and check you are still requesting a new report, not downloading an old one.",
          "hi": {
            "step": "नई रिपोर्ट का अनुरोध करें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Settled Transactions",
          "tool": "Flipkart Website",
          "detail": "Choose Settled Transactions, the report type named at the end of this flow portal path. This is the payment or settlement data for the upload.",
          "watchOut": "Choosing a sales or fulfillment report downloads the wrong file for the payment upload.",
          "hi": {
            "step": "सेटल्ड ट्रांज़ैक्शंस",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Select date range (month)",
          "tool": "Flipkart Website",
          "detail": "Select the date range for the month you are uploading. The workbook specifies the date range as the month for this flow.",
          "watchOut": "Wrong dates load settled transactions for the wrong period, so read the range back before submitting.",
          "hi": {
            "step": "दिनांक सीमा चुनें (महीना)",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Submit",
          "tool": "Flipkart Website",
          "detail": "Submit the request for that date range. After submitting, the Settled Transactions report becomes the one to download next.",
          "watchOut": "Do not download an older settlement file by mistake. Submit first, then download the new report.",
          "hi": {
            "step": "सबमिट करें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Download file",
          "tool": "Flipkart Website",
          "detail": "Download the Settled Transactions file you just submitted. Save it somewhere you can find it again for the ReconCentral upload below.",
          "watchOut": "Check the file is the settlement download for the selected month, not a sales or returns report.",
          "hi": {
            "step": "फ़ाइल डाउनलोड करें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Upload the downloaded file in the ReconCentral app",
          "tool": "ReconCentral",
          "detail": "The workbook lists uploading the downloaded file into ReconCentral here, before the navigation steps that follow. Keep the file ready for the Upload step below.",
          "watchOut": "This step appears too early in the workbook order. Do not try to upload before the Go to ReconCentral steps below.",
          "hi": {
            "step": "डाउनलोड की गई फ़ाइल ReconCentral ऐप में अपलोड करें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Go to ReconCentral",
          "tool": "ReconCentral",
          "detail": "Go to ReconCentral in your browser. You will upload the downloaded settlement file through its Uploads page.",
          "watchOut": "Use the signed-in ReconCentral app you normally upload to, not a different page or report.",
          "hi": {
            "step": "ReconCentral पर जाएँ",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Data & Setup",
          "tool": "ReconCentral",
          "detail": "Open Data and Setup, then Uploads. UploadPage.jsx is titled Upload Data and starts with Select Dataset Type.",
          "watchOut": "The Data and Setup wording is not printed on UploadPage.jsx itself, so follow the app navigation to Uploads.",
          "hi": {
            "step": "Data & Setup",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Flipkart",
          "tool": "ReconCentral",
          "detail": "Click Flipkart among the marketplace buttons on the Uploads page. UploadPage.jsx lists this button with the label Flipkart.",
          "watchOut": "Selecting another marketplace changes the dataset choices and uploads the file to the wrong marketplace.",
          "hi": {
            "step": "Flipkart",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Choose file type: FK Settlement Reports",
          "tool": "ReconCentral",
          "detail": "Choose the settlement file type. The workbook step says FK Settlement Reports, and the dataset button on UploadPage.jsx reads FK Settlement Report, singular.",
          "watchOut": "Choosing Sales / Orders or Returns loads the settlement file as the wrong kind of data.",
          "hi": {
            "step": "फ़ाइल का प्रकार चुनें: FK Settlement Reports",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Upload",
          "tool": "ReconCentral",
          "detail": "Drop the downloaded settlement file into the drop area. FK settlement then shows a Ready to Upload panel where you upload all sheets at once or one sheet at a time.",
          "watchOut": "Do not leave the panel before the sheets finish. The panel shows per-sheet progress while it runs.",
          "hi": {
            "step": "अपलोड करें",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Done",
          "tool": "ReconCentral",
          "detail": "Wait until the result shows the rows saved across the sheets. UploadPage.jsx polls the settlement job and shows a result or an error when it ends.",
          "watchOut": "Closing or retrying early can start the same settlement upload again. Wait for Done or an error first.",
          "hi": {
            "step": "हो गया",
            "note": "",
            "extra": ""
          }
        },
        {
          "step": "Mention the upload month in Remarks",
          "tool": "ReconCentral",
          "detail": "After a successful upload, mention the upload month in Remarks and save it. UploadPage.jsx shows this remark box after a successful upload.",
          "watchOut": "Without the month in Remarks, settlement batches for different months are hard to tell apart.",
          "hi": {
            "step": "Remarks में अपलोड का महीना लिखें",
            "note": "",
            "extra": ""
          }
        }
      ],
      "labelHi": "पेमेंट डेटा अपलोड",
      "portalPathHi": [
        "Flipkart Seller Hub",
        "रिपोर्ट्स",
        "Report Center",
        "नई रिपोर्ट का अनुरोध करें",
        "सेटल्ड ट्रांज़ैक्शंस"
      ]
    }
  ]
};

export const SOP_UI_STRINGS = {
  "en": {
    "Data Upload SOP": "Data Upload SOP",
    "Marketplace-wise, step-by-step SOPs for order, return and payment data uploads.": "Marketplace-wise, step-by-step SOPs for order, return and payment data uploads.",
    "Data Upload SOP — Marketplace wise": "Data Upload SOP — Marketplace wise",
    "Portal path:": "Portal path:",
    "Steps": "Steps",
    "Tool": "Tool",
    "Notes": "Notes",
    "Additional info:": "Additional info:",
    "Open Uploads": "Open Uploads",
    "Order Data Upload": "Order Data Upload",
    "Return Data Upload": "Return Data Upload",
    "Payment Data Upload": "Payment Data Upload"
  },
  "hi": {
    "Data Upload SOP": "डेटा अपलोड SOP",
    "Marketplace-wise, step-by-step SOPs for order, return and payment data uploads.": "मार्केटप्लेस के अनुसार, ऑर्डर, रिटर्न और पेमेंट डेटा अपलोड के लिए स्टेप-बाय-स्टेप SOP।",
    "Data Upload SOP — Marketplace wise": "डेटा अपलोड SOP — मार्केटप्लेस के अनुसार",
    "Portal path:": "पोर्टल का रास्ता:",
    "Steps": "स्टेप्स",
    "Tool": "टूल",
    "Notes": "नोट्स",
    "Additional info:": "अतिरिक्त जानकारी:",
    "Open Uploads": "अपलोड खोलें",
    "Order Data Upload": "ऑर्डर डेटा अपलोड",
    "Return Data Upload": "रिटर्न डेटा अपलोड",
    "Payment Data Upload": "पेमेंट डेटा अपलोड"
  }
};
