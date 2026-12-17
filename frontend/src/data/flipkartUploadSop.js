// Flipkart data-upload SOP, transcribed from the operator workbook
// "Sop of data upload flipkart" (sheets: Order, Return, Payment).
// Spelling lightly cleaned; step order, tools and notes are the workbook's.
// Each step also carries newcomer detail/watchOut guidance and Hindi (hi)
// variants for step, note, extra, detail and watchOut; SOP_UI_STRINGS holds
// the page-level EN/HI labels. New marketplaces append their own SOP object
// of this shape to SOP_MARKETPLACES in the page.
export const FLIPKART_UPLOAD_SOP = {
  "marketplace": "flipkart",
  "label": "Flipkart",
  "flows": [
    {
      "key": "orders",
      "label": "Order Data Upload",
      "dataset": "orders",
      "datasetLabel": "Sales / orders",
      "portalPath": [
        "Flipkart Seller Hub",
        "Reports",
        "Report Center",
        "Request New Reports",
        "Tax Reports",
        "Sales Report"
      ],
      "steps": [
        {
          "step": "Go to Flipkart Seller Hub",
          "tool": "Flipkart Website",
          "note": "Take the amount from the \"Before Discount Amount\" column.",
          "detail": "Open Flipkart Seller Hub at seller.flipkart.com and sign in. The workbook note on this step says the amount to take from the report is the Before Discount Amount column. The handwritten notes call it Before Discount Price, usually column Q; confirm the live header name in the file and check it on a row where quantity is greater than one before you copy values.",
          "watchOut": "Use the Before Discount Amount column for the amount, not the amount after discount.",
          "hi": {
            "step": "Flipkart Seller Hub पर जाएँ",
            "note": "\"Before Discount Amount\" कॉलम से राशि लें।",
            "extra": "",
            "detail": "seller.flipkart.com पर Flipkart Seller Hub खोलें और sign in करें। इस step के workbook note में कहा गया है कि report से जो राशि लेनी है, वह Before Discount Amount कॉलम वाली है। handwritten notes में इसे Before Discount Price (आमतौर पर कॉलम Q) कहा गया है; file में असली header नाम confirm करें और quantity एक से अधिक वाली row पर जाँच लें।",
            "watchOut": "राशि के लिए Before Discount Amount कॉलम का उपयोग करें, discount के बाद वाली राशि का नहीं।"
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
            "extra": "My Listing",
            "detail": "Flipkart से report download करें, workbook में दिए गए My Listing file का उपयोग करके। Selling Channel, Category और Brand के लिए, Google Sheet dataset से VLOOKUP या INDEX-MATCH लगाकर values लें।",
            "watchOut": "Selling Channel, Category या Brand अंदाज़ से न लिखें। हर एक को Google Sheet dataset में देखकर भरें।"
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
            "extra": "Downloads",
            "detail": "Report Center में Downloads खोलें और जो report आपने अभी download की है, उसे खोजें। महीने की download में अवधि के बाहर के records भी आ सकते हैं, इसलिए केवल इस upload के records रखें और बाकी records file से हटा दें।",
            "watchOut": "अवधि के बाहर के extra records upload करने से गलत महीने का data आ जाएगा।"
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
            "extra": "लिस्टिंग फ़ाइल डाउनलोड करें",
            "detail": "Report Center में Request New Reports चुनें। इस step के workbook extra में Download listing file लिखा है, इसलिए नीचे master update के लिए वह listing file भी save कर लें।",
            "watchOut": "listing file छोड़ें नहीं। बाद के steps में master में न मौजूद records जोड़ने के लिए इसकी ज़रूरत होगी।"
          }
        },
        {
          "step": "Tax Reports",
          "tool": "Flipkart Website",
          "extra": "Records not in the master: add them to the master using VLOOKUP from the new listing file.",
          "detail": "In the Request New Report drawer, open the Tax Reports tab. It contains the Sales Report used for orders. Also download the listing file here for the master updates in the note.",
          "watchOut": "A record left out of the master cannot be matched cleanly in the later lookup steps.",
          "hi": {
            "step": "टैक्स रिपोर्ट्स",
            "note": "",
            "extra": "मास्टर में नहीं मौजूद रिकॉर्ड: नई लिस्टिंग फ़ाइल से VLOOKUP का उपयोग करके उन्हें मास्टर में जोड़ें।",
            "detail": "Request New Report drawer में Tax Reports tab खोलें। इसी में orders के लिए Sales Report है। यहाँ से listing file भी download करें, ताकि आगे master update हो सके।",
            "watchOut": "जो record master में छूट गया, वह बाद के lookup steps में ठीक से match नहीं होगा।"
          }
        },
        {
          "step": "Sales Reports",
          "tool": "Flipkart Website",
          "detail": "Inside Tax Reports, choose the Sales Report item and click REQUEST REPORT. This downloads the sales (orders) report for the period you are uploading.",
          "watchOut": "Choosing a different report type downloads the wrong file for the orders upload.",
          "hi": {
            "step": "सेल्स रिपोर्ट्स",
            "note": "",
            "extra": "",
            "detail": "Tax Reports के अंदर Sales Report item चुनें और REQUEST REPORT पर click करें। इससे upload किए जाने वाले period की sales (orders) report download होगी।",
            "watchOut": "दूसरा report type चुनने से orders upload के लिए गलत file download होगी।"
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
            "extra": "",
            "detail": "इस upload के लिए date range चुनें, जैसा workbook में कहा गया है — महीनेवार या साप्ताहिक। जो dates आप चुनेंगे, उसी से तय होगा कि file में कौन से order records आएँगे।",
            "watchOut": "गलत dates चुनने से गलत records आ जाएँगे, जिनमें इस महीने के upload से बाहर के records भी शामिल होंगे।"
          }
        },
        {
          "step": "Remove double quotes from SKU and FSN columns",
          "tool": "Excel",
          "detail": "Select only the SKU and FSN cells first, then use Excel Find & Replace inside that selection to remove the double quote marks. After this cleanup the values should be plain SKU and FSN text with no quote characters.",
          "watchOut": "Run Find & Replace only on the selected SKU/FSN cells, never the whole sheet. Keep meaningful punctuation and leading zeros, and keep identifiers as text so no digits are lost. Leftover quotes stop SKU and FSN values matching the clean values used later.",
          "hi": {
            "step": "SKU और FSN कॉलम से डबल कोट्स हटाएँ",
            "note": "",
            "extra": "",
            "detail": "पहले केवल SKU और FSN cells चुनें, फिर उन्हीं cells में Excel Find & Replace से double quote हटाएँ। इस सफ़ाई के बाद values में केवल साफ़ SKU और FSN text रहना चाहिए, कोई quote वाला अक्षर नहीं।",
            "watchOut": "Find & Replace केवल चुने हुए SKU/FSN cells पर चलाएँ, पूरी sheet पर नहीं। meaningful punctuation और leading zeros बनाए रखें, और identifiers को text रखें ताकि कोई digit न खोए। बचे हुए quotes के कारण SKU और FSN values बाद में उपयोग होने वाली साफ़ values से match नहीं होंगी।"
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
            "extra": "",
            "detail": "SKU कॉलम में values की शुरुआत से Sku : वाला text हटाएँ। केवल साफ़ SKU value बची रहनी चाहिए।",
            "watchOut": "यदि Sku : बचा रह गया, तो यह SKU दूसरी rows या sheets में साफ़ किए गए उसी SKU से match नहीं होगा।"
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
            "extra": "",
            "detail": "Workbook में बताए गए अनावश्यक zeros और colon हटाएँ। जिन values को ठीक करना है, उन्हें साफ़ करें ताकि एक ही item हर जगह एक ही तरीके से लिखा जाए।",
            "watchOut": "extra zeros या colons के कारण एक ही SKU या FSN lookup में अलग value जैसा लगेगा।"
          }
        },
        {
          "step": "Correct the date format of the Order Date column",
          "tool": "Excel",
          "detail": "Format the Order Date column in Excel as YYYY-MM-DD (for example 2026-11-05), then filter the column so only the period you are uploading stays in the file.",
          "watchOut": "Mixed or text dates can be misread, so check the whole column uses YYYY-MM-DD. Remove rows outside your upload period before saving.",
          "hi": {
            "step": "Order Date कॉलम का दिनांक फ़ॉर्मेट ठीक करें",
            "note": "",
            "extra": "",
            "detail": "Excel में Order Date कॉलम का format YYYY-MM-DD करें (उदाहरण 2026-11-05), फिर कॉलम पर filter लगाकर केवल वही period रखें जो आप upload कर रहे हैं।",
            "watchOut": "मिले-जुले या text वाले dates ग़लत पढ़े जा सकते हैं, इसलिए जाँचें कि पूरा कॉलम YYYY-MM-DD में है। save करने से पहले upload period से बाहर की rows हटा दें।"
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
            "extra": "",
            "detail": "file भरने से पहले ReconCentral से template download करें। UploadPage.jsx पर orders dataset के लिए Download template बटन है, जिसमें 2-3 sample rows भी आती हैं।",
            "watchOut": "portal file को जैसी है वैसी upload न करें। ReconCentral template भरें, जिसमें expected fields दिखाए गए हैं।"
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
            "extra": "",
            "detail": "download किए गए template को कॉलम-दर-कॉलम अपनी साफ़ report values से भरें। हर value को template के header में दिए गए field से match करें।",
            "watchOut": "यदि कोई value ग़लत कॉलम में paste हो गई, तो वह ग़लत field के नीचे upload होगी, इसलिए headers को row-दर-row जाँचें।"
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
            "extra": "",
            "detail": "Category के आधार पर VLOOKUP लगाकर selling channel data लाएँ। यह workbook के उसी निर्देश को दोहराता है कि Selling Channel Google Sheet dataset से लेना है।",
            "watchOut": "selling channel याद से न लिखें। जो Category match न हो, उसे अंदाज़ से न भरें, पहले जाँचें।"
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
            "extra": "",
            "detail": "Shopsy records को filter करें और उन rows के लिए Selling Channel कॉलम में shopsy लिखें, बिल्कुल वैसे ही जैसे workbook में लिखा है।",
            "watchOut": "Shopsy rows के लिए ग़लत शब्द लिखने से Shopsy orders ग़लत selling channel में चले जाएँगे।"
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
            "extra": "",
            "detail": "जिन records का Selling Channel Shopsy नहीं है, उनके लिए Selling Channel कॉलम में Flipkart लिखें। यह file की बाकी सभी rows पर लागू होगा।",
            "watchOut": "कॉलम खाली छोड़ने से, या किसी Flipkart row को shopsy लिखने से, दोनों channels आपस में मिल जाएँगे।"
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
            "extra": "",
            "detail": "Warehouse ID पर VLOOKUP लगाकर हर row के लिए warehouse city लाएँ। city lookup से आएगी, जिसकी कुंजी file में पहले से मौजूद Warehouse ID है।",
            "watchOut": "warehouse city खाली न छोड़ें और अंदाज़ से न लिखें। जिन IDs पर कोई city न आए, उन्हें जाँचें।"
          }
        },
        {
          "step": "Go to ReconCentral app → Data & Setup",
          "tool": "ReconCentral",
          "detail": "Go to the ReconCentral app and open Data and Setup, then Uploads. UploadPage.jsx is the Upload Data page, with Step 1 Select dataset type at the top.",
          "watchOut": "Use the Uploads page for this file. Other pages link there instead of uploading marketplace files themselves.",
          "hi": {
            "step": "ReconCentral ऐप → Data & Setup पर जाएँ",
            "note": "",
            "extra": "",
            "detail": "ReconCentral ऐप में जाएँ और Data and Setup खोलें, फिर Uploads पर जाएँ। UploadPage.jsx ही Upload Data page है, जिसके सबसे ऊपर Step 1 Select dataset type दिखता है।",
            "watchOut": "इस file के लिए Uploads page का उपयोग करें। दूसरे pages वहाँ link देते हैं, marketplace files खुद upload नहीं करते।"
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
            "extra": "",
            "detail": "Uploads page पर Upload step खोलें। वहाँ आपको marketplace buttons, dataset choices और file drop करने की जगह दिखनी चाहिए।",
            "watchOut": "यदि यहाँ marketplace या dataset पहले से ग़लत चुना है, तो file डालने से पहले रुकें और selection ठीक करें।"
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
            "extra": "",
            "detail": "marketplace buttons में से Flipkart पर click करें। UploadPage.jsx में यह बटन Flipkart नाम से दिया गया है।",
            "watchOut": "दूसरा marketplace चुनने से dataset list बदल जाएगी और file ग़लत जगह चली जाएगी।"
          }
        },
        {
          "step": "Sale Orders",
          "tool": "ReconCentral",
          "detail": "Choose the orders dataset. The workbook calls it Sale Orders, and the button on UploadPage.jsx reads Sales / orders.",
          "watchOut": "Choosing Returns or a settlement dataset loads this orders file as the wrong kind of data.",
          "hi": {
            "step": "सेल ऑर्डर्स",
            "note": "",
            "extra": "",
            "detail": "orders dataset चुनें। Workbook इसे Sale Orders कहता है, और UploadPage.jsx पर इसका बटन Sales / orders पढ़ा जाता है।",
            "watchOut": "Returns या settlement dataset चुनने से यह orders file ग़लत तरह के data के रूप में load हो जाएगी।"
          }
        },
        {
          "step": "Upload",
          "tool": "ReconCentral",
          "detail": "Drop the cleaned template file into the Drag & drop your file here area, or click to browse. For orders, UploadPage.jsx starts the upload automatically after you drop the file.",
          "watchOut": "Check the Already uploaded banner if it appears, and make sure you dropped the cleaned template file, not the raw portal download.",
          "hi": {
            "step": "अपलोड करें",
            "note": "",
            "extra": "",
            "detail": "साफ़ की गई template file को Drag & drop your file here वाली जगह में डालें, या click करके browse करें। orders के लिए, file डालने के बाद UploadPage.jsx upload खुद शुरू कर देता है।",
            "watchOut": "यदि Already uploaded banner दिखे, तो उसे जाँचें, और ध्यान दें कि आपने raw portal download नहीं, साफ़ की गई template file डाली है।"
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
            "extra": "",
            "detail": "upload फिर से शुरू करने के बजाय upload result का इंतज़ार करें। orders upload पहले processing दिखाता है, फिर result या Try again वाले विकल्प के साथ error दिखाता है।",
            "watchOut": "जब तक upload processing में है, तब तक वही file फिर से upload न करें। पहले result का इंतज़ार करें।"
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
            "extra": "",
            "detail": "सफल upload के बाद, Remarks में upload का महीना लिखें और save करें। UploadPage.jsx में remark box के साथ March 2026 orders batch का उदाहरण दिखता है।",
            "watchOut": "Remarks में महीने का नोट छोड़ने से history में इस batch को अगले महीने के upload से अलग पहचानना मुश्किल होगा।"
          }
        }
      ],
      "labelHi": "ऑर्डर डेटा अपलोड",
      "portalPathHi": [
        "Flipkart Seller Hub",
        "Reports",
        "Report Center",
        "Request New Reports",
        "Tax Reports",
        "Sales Report"
      ],
      "checklist": {
        "en": {
          "report": "Sales Report — Tax Reports tab (Request New Reports → Tax Reports → Sales Report)",
          "format": ".csv, .xlsx or .xls · max 50 MB · first sheet · row 1 = headers",
          "dateBasis": "Order Date — use the same From/To you record in Remarks",
          "access": "Seller Hub sign-in + ReconCentral operator account",
          "destination": "Uploads → Flipkart → Sales / orders, then Sales Analysis (/sales)"
        },
        "hi": {
          "report": "Sales Report — टैक्स रिपोर्ट्स टैब",
          "format": ".csv, .xlsx या .xls · अधिकतम 50 MB · पहली शीट · row 1 = हेडर",
          "dateBasis": "ऑर्डर डेट — वही From/To जो रिमार्क में लिखें",
          "access": "Seller Hub लॉगिन + ReconCentral ऑपरेटर अकाउंट",
          "destination": "Uploads → Flipkart → Sales / orders, फिर Sales Analysis (/sales)"
        }
      },
      "fileChecks": {
        "en": [
          "One row per Order Item ID — re-uploading updates that order in place.",
          "A wrong file extension is refused before anything is saved.",
          "Headers must be on row 1; completely blank rows are ignored."
        ],
        "hi": [
          "हर Order Item ID के लिए एक row — दोबारा अपलोड उसी ऑर्डर को update करता है।",
          "गलत एक्सटेंशन वाली फ़ाइल कुछ भी सेव होने से पहले रुक जाती है।",
          "हेडर row 1 पर होना चाहिए; पूरी तरह खाली rows छोड़ी जाती हैं।"
        ]
      },
      "fieldMap": [
        {
          "sourceHeader": "Before Discount Amount (portal sales report)",
          "targetHeader": "Amount -> final_invoice_amount",
          "required": true,
          "type": "decimal",
          "example": "899"
        },
        {
          "sourceHeader": "Order ID",
          "targetHeader": "order_id",
          "required": true,
          "type": "text",
          "example": "OD12345678901"
        },
        {
          "sourceHeader": "Order Item ID",
          "targetHeader": "order_item_id",
          "required": true,
          "type": "text",
          "example": "123456789012345678"
        },
        {
          "sourceHeader": "FSN",
          "targetHeader": "fsn",
          "required": false,
          "type": "text",
          "example": "FSNABC0001"
        },
        {
          "sourceHeader": "SKU",
          "targetHeader": "sku",
          "required": false,
          "type": "text",
          "example": "SKU-TEE-BLK-M"
        },
        {
          "sourceHeader": "Selling Channel",
          "targetHeader": "selling_channel",
          "required": false,
          "type": "text",
          "example": "Flipkart"
        },
        {
          "sourceHeader": "Category",
          "targetHeader": "category",
          "required": false,
          "type": "text",
          "example": "Apparel"
        },
        {
          "sourceHeader": "Brand",
          "targetHeader": "brand",
          "required": false,
          "type": "text",
          "example": "Youthnic"
        },
        {
          "sourceHeader": "HSN Code",
          "targetHeader": "hsn_code",
          "required": false,
          "type": "text",
          "example": "61091000"
        },
        {
          "sourceHeader": "Order Type",
          "targetHeader": "order_type",
          "required": false,
          "type": "text",
          "example": "Customer"
        },
        {
          "sourceHeader": "Fulfilment Type",
          "targetHeader": "fulfilment_type",
          "required": false,
          "type": "text",
          "example": "FBF"
        },
        {
          "sourceHeader": "Order Date",
          "targetHeader": "order_date",
          "required": true,
          "type": "date",
          "example": "2026-04-05"
        },
        {
          "sourceHeader": "QTY",
          "targetHeader": "qty",
          "required": true,
          "type": "integer",
          "example": "1"
        },
        {
          "sourceHeader": "Amount",
          "targetHeader": "final_invoice_amount",
          "required": true,
          "type": "decimal",
          "example": "899"
        },
        {
          "sourceHeader": "Customer's Delivery State",
          "targetHeader": "delivery_state",
          "required": false,
          "type": "text",
          "example": "Maharashtra"
        },
        {
          "sourceHeader": "Customer's Delivery Pincode",
          "targetHeader": "delivery_pincode",
          "required": false,
          "type": "text",
          "example": "400001"
        },
        {
          "sourceHeader": "Warehouse ID",
          "targetHeader": "warehouse_id",
          "required": false,
          "type": "text",
          "example": "WH-MUM-01"
        },
        {
          "sourceHeader": "Warehouse City",
          "targetHeader": "warehouse_city",
          "required": false,
          "type": "text",
          "example": "Mumbai"
        },
        {
          "sourceHeader": "Google Sheet dataset (VLOOKUP/INDEX-MATCH)",
          "targetHeader": "Selling Channel / Category / Brand",
          "required": false,
          "type": "text",
          "example": "Flipkart / Apparel / Youthnic"
        }
      ],
      "fixtures": {
        "ordersRows": [
          {
            "Order ID": "OD12345678901",
            "Order Item ID": "123456789012345678",
            "FSN": "FSNABC0001",
            "SKU": "SKU-TEE-BLK-M",
            "Selling Channel": "Flipkart",
            "Category": "Apparel",
            "Brand": "Youthnic",
            "HSN Code": "61091000",
            "Order Type": "Customer",
            "Fulfilment Type": "FBF",
            "Order Date": "2026-04-05",
            "QTY": "1",
            "Amount": "899",
            "Customer's Delivery State": "Maharashtra",
            "Customer's Delivery Pincode": "400001",
            "Warehouse ID": "WH-MUM-01",
            "Warehouse City": "Mumbai",
            "_note": "synthetic, verbatim TEMPLATE_SAMPLES.orders[0] backend/routes/upload.js:106"
          },
          {
            "Order ID": "OD12345678902",
            "Order Item ID": "123456789012345679",
            "FSN": "FSNABC0002",
            "SKU": "SKU-TEE-WHT-L",
            "Selling Channel": "Flipkart",
            "Category": "Apparel",
            "Brand": "Youthnic",
            "HSN Code": "61091000",
            "Order Type": "Customer",
            "Fulfilment Type": "FBF",
            "Order Date": "2026-04-06",
            "QTY": "2",
            "Amount": "1598",
            "Customer's Delivery State": "Karnataka",
            "Customer's Delivery Pincode": "560001",
            "Warehouse ID": "WH-BLR-02",
            "Warehouse City": "Bengaluru",
            "_note": "synthetic, verbatim TEMPLATE_SAMPLES.orders[1] backend/routes/upload.js:107"
          }
        ],
        "returnsRows": [],
        "paymentSheets": []
      },
      "remarksExample": {
        "en": "Nov 2026 orders batch — Sales Report downloaded 12 Dec 2026, Order Date 1 Nov 2026 to 30 Nov 2026.",
        "hi": "Nov 2026 ऑर्डर्स बैच — Sales Report डाउनलोड 12 Dec 2026, Order Date 1 Nov 2026 से 30 Nov 2026।"
      },
      "coverageNote": {
        "en": "Coverage shows the stored Order Date range across all history, not just this batch. After uploading, the range on Uploads should include your From/To dates.",
        "hi": "कवरेज पूरे इतिहास की सेव Order Date रेंज दिखाता है, सिर्फ़ यह बैच नहीं। अपलोड के बाद Uploads पर रेंज में आपकी From/To डेट्स आनी चाहिए।"
      },
      "downstream": {
        "en": {
          "page": "Sales Analysis",
          "path": "/sales",
          "trace": "Use the Dashboard header search or click an Order Item ID in Sales to open its order drawer."
        },
        "hi": {
          "page": "Sales Analysis",
          "path": "/sales",
          "trace": "Dashboard सर्च इस्तेमाल करें या Sales में Order Item ID पर क्लिक करें।"
        }
      }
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
            "extra": "",
            "detail": "seller.flipkart.com पर Flipkart Seller Hub खोलें और sign in करें। Desktop code में यही address portalSession.js में Flipkart manual login URL के रूप में उपयोग होता है।",
            "watchOut": "Reports खोजने से पहले सुनिश्चित करें कि आप sign in हैं और seller dashboard पर हैं।"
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
            "extra": "",
            "detail": "Seller Hub में Reports खोलें। यह returns के लिए workbook portal path का दूसरा पड़ाव है।",
            "watchOut": "dashboard shortcut से report न माँगें। Reports वाले रास्ते से जाएँ ताकि आप Report Center में पहुँचें।"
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
            "extra": "",
            "detail": "Report Center खोलें, जहाँ माँगी गई reports संभाली और download की जाती हैं। returns portal path यहाँ से आगे Request New Report तक जाता है।",
            "watchOut": "केवल Downloads खोलना काफ़ी नहीं है। आपको महीने के लिए नई माँगी गई Return report चाहिए।"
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
            "extra": "",
            "detail": "Report Center में Request New Report चुनें। इस flow में एकवचन वाला शब्द उपयोग होता है, orders flow से अलग।",
            "watchOut": "यदि portal में शब्द अलग दिखे, तो रुककर जाँचें कि आप अब भी नई report माँग रहे हैं, पुरानी report download नहीं कर रहे।"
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
            "extra": "",
            "detail": "Fulfillment Report चुनें। Workbook portal path में Return वाला विकल्प Fulfillment Report के नीचे दिया गया है।",
            "watchOut": "दूसरी report family चुनने से ऐसी file download होगी जो इस upload के लिए returns file नहीं है।"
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
            "extra": "",
            "detail": "Return चुनें, जो workbook में बताए गए Fulfillment Report का रूप है। यही वह report type है जिसे आप आगे submit करेंगे।",
            "watchOut": "Sales या orders report types से आपको वे return records नहीं मिलेंगे जिनकी इस upload को ज़रूरत है।"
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
            "extra": "",
            "detail": "जिस महीने के returns upload कर रहे हैं, वह महीना चुनें। जो महीना आप चुनेंगे, उसी से तय होगा कि report में कौन से return records आएँगे।",
            "watchOut": "ग़लत महीना चुनने से ग़लत अवधि के returns load होंगे, इसलिए submit करने से पहले महीना फिर से पढ़कर जाँचें।"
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
            "extra": "",
            "detail": "उस महीने के लिए request submit करें। submit करने के बाद, वही report अगले step में download करने वाली बनेगी।",
            "watchOut": "ग़लती से list में से पुरानी report download न करें। पहले submit करें, फिर नई report download करें।"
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
            "extra": "",
            "detail": "जो Return report आपने अभी submit की है, उसे download करें। file को ऐसी जगह save करें जहाँ वह नीचे ReconCentral upload के लिए फिर से मिल जाए।",
            "watchOut": "जाँचें कि download की गई file चुने गए महीने की Return report है, orders file नहीं।"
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
            "extra": "",
            "detail": "Workbook में download की गई file को ReconCentral में upload करने की बात यहाँ दी गई है, आगे आने वाले navigation steps से पहले। file को नीचे Upload step के लिए तैयार रखें।",
            "watchOut": "यह step workbook क्रम में बहुत जल्दी दिखता है। नीचे दिए गए Go to ReconCentral steps से पहले upload करने की कोशिश न करें।"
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
            "extra": "",
            "detail": "अपने browser में ReconCentral पर जाएँ। download की गई returns file आप उसकी Uploads page से upload करेंगे।",
            "watchOut": "sign in किए गए उसी ReconCentral ऐप का उपयोग करें जिसमें आप आमतौर पर upload करते हैं, किसी दूसरे page या report का नहीं।"
          }
        },
        {
          "step": "Data & Setup",
          "tool": "ReconCentral",
          "detail": "Open Data and Setup, then Uploads. UploadPage.jsx is titled Upload Data and starts with Select dataset type.",
          "watchOut": "The Data and Setup wording is not printed on UploadPage.jsx itself, so follow the app navigation to Uploads.",
          "hi": {
            "step": "Data & Setup",
            "note": "",
            "extra": "",
            "detail": "Data and Setup खोलें, फिर Uploads पर जाएँ। UploadPage.jsx का शीर्षक Upload Data है और यह Select dataset type से शुरू होता है।",
            "watchOut": "Data and Setup शब्द UploadPage.jsx पर खुद नहीं छपा है, इसलिए ऐप के navigation से Uploads तक जाएँ।"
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
            "extra": "",
            "detail": "Uploads page पर marketplace buttons में से Flipkart पर click करें। UploadPage.jsx में यह बटन Flipkart नाम से दिया गया है।",
            "watchOut": "दूसरा marketplace चुनने से dataset choices बदल जाएँगी और file ग़लत marketplace में upload हो जाएगी।"
          }
        },
        {
          "step": "Choose file type: Return",
          "tool": "ReconCentral",
          "detail": "Choose the returns file type. The workbook step says Return, and the dataset button on UploadPage.jsx reads Returns.",
          "watchOut": "Choosing Sales / orders loads the returns file as orders, so pick the Returns dataset.",
          "hi": {
            "step": "फ़ाइल का प्रकार चुनें: Return (रिटर्न)",
            "note": "",
            "extra": "",
            "detail": "returns file type चुनें। Workbook step में Return लिखा है, और UploadPage.jsx पर dataset बटन Returns पढ़ा जाता है।",
            "watchOut": "Sales / orders चुनने से returns file orders के रूप में load हो जाएगी, इसलिए Returns dataset चुनें।"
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
            "extra": "",
            "detail": "download की गई returns file को drop area में डालें, या click करके उसे browse करें। returns के लिए, file डालने के बाद UploadPage.jsx upload खुद शुरू कर देता है।",
            "watchOut": "यदि Already uploaded banner दिखे, तो उसे जाँचें, और file डालने से पहले पुष्टि करें कि यह इस महीने की Return file है।"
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
            "extra": "",
            "detail": "upload के पूरा होने और उसका result दिखने का इंतज़ार करें। यदि file reject हो जाए, तो error Try again विकल्प के साथ स्क्रीन पर बना रहता है।",
            "watchOut": "एक ही file दो बार न डालें। result का इंतज़ार करें, फिर फिर से कोशिश करने से पहले कोई भी error message जाँचें।"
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
            "extra": "",
            "detail": "सफल upload के बाद, Remarks में upload का महीना लिखें और save करें। UploadPage.jsx सफल upload के बाद यह remark box दिखाता है।",
            "watchOut": "Remarks में महीना न लिखने से, बाद में अलग-अलग महीनों के return batches को अलग पहचानना मुश्किल होगा।"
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
      ],
      "checklist": {
        "en": {
          "report": "Returns — Fulfilment Reports tab (Request New Reports → Fulfilment Reports → Returns)",
          "format": ".csv, .xlsx or .xls · Return Data / Returns sheet preferred · row 1 = headers",
          "dateBasis": "Portal Select Date Range; coverage counts the return requested date",
          "access": "Seller Hub sign-in + ReconCentral operator account",
          "destination": "Uploads → Flipkart → Returns, then Return Analysis (/returns)"
        },
        "hi": {
          "report": "Returns — फुलफिलमेंट रिपोर्ट्स टैब",
          "format": ".csv, .xlsx या .xls · Return Data / Returns शीट बेहतर · row 1 = हेडर",
          "dateBasis": "पोर्टल Select Date Range; कवरेज रिटर्न माँगने की डेट गिनता है",
          "access": "Seller Hub लॉगिन + ReconCentral ऑपरेटर अकाउंट",
          "destination": "Uploads → Flipkart → Returns, फिर Return Analysis (/returns)"
        }
      },
      "fileChecks": {
        "en": [
          "One row per Order Item ID; a return with no Order Item ID is still saved under a RET_… key.",
          "Return Data or Returns sheet is preferred when the file has one.",
          "Headers must be on row 1."
        ],
        "hi": [
          "हर Order Item ID के लिए एक row; बिना Order Item ID का रिटर्न भी RET_… key से सेव होता है।",
          "फ़ाइल में Return Data या Returns शीट हो तो वही ली जाती है।",
          "हेडर row 1 पर होना चाहिए।"
        ]
      },
      "fieldMap": [
        {
          "sourceHeader": "return_id",
          "targetHeader": "return_id",
          "required": false,
          "type": "text",
          "example": "RET001"
        },
        {
          "sourceHeader": "order_item_id",
          "targetHeader": "order_item_id",
          "required": false,
          "type": "text",
          "example": "123456789012345678"
        },
        {
          "sourceHeader": "fulfilment_type",
          "targetHeader": "fulfilment_type",
          "required": false,
          "type": "text",
          "example": "FBF"
        },
        {
          "sourceHeader": "return_requested_date",
          "targetHeader": "return_requested_date",
          "required": false,
          "type": "date",
          "example": "2026-04-10"
        },
        {
          "sourceHeader": "return_approval_date",
          "targetHeader": "return_approval_date",
          "required": false,
          "type": "date",
          "example": "2026-04-11"
        },
        {
          "sourceHeader": "return_status",
          "targetHeader": "return_status",
          "required": false,
          "type": "text",
          "example": "Completed"
        },
        {
          "sourceHeader": "return_reason",
          "targetHeader": "return_reason",
          "required": false,
          "type": "text",
          "example": "Size issue"
        },
        {
          "sourceHeader": "return_sub_reason",
          "targetHeader": "return_sub_reason",
          "required": false,
          "type": "text",
          "example": "Too large"
        },
        {
          "sourceHeader": "return_type",
          "targetHeader": "return_type",
          "required": false,
          "type": "text",
          "example": "customer_return"
        },
        {
          "sourceHeader": "return_result",
          "targetHeader": "return_result",
          "required": false,
          "type": "text",
          "example": "Approved"
        },
        {
          "sourceHeader": "return_expectation",
          "targetHeader": "return_expectation",
          "required": false,
          "type": "text",
          "example": "Refund"
        },
        {
          "sourceHeader": "reverse_logistics_tracking_id",
          "targetHeader": "reverse_logistics_tracking_id",
          "required": false,
          "type": "text",
          "example": "RL123456"
        },
        {
          "sourceHeader": "sku",
          "targetHeader": "sku",
          "required": false,
          "type": "text",
          "example": "SKU-TEE-BLK-M"
        },
        {
          "sourceHeader": "fsn",
          "targetHeader": "fsn",
          "required": false,
          "type": "text",
          "example": "FSNABC0001"
        },
        {
          "sourceHeader": "product_title",
          "targetHeader": "product_title",
          "required": false,
          "type": "text",
          "example": "Black Tee M"
        },
        {
          "sourceHeader": "quantity",
          "targetHeader": "quantity",
          "required": false,
          "type": "integer",
          "example": "1"
        },
        {
          "sourceHeader": "return_completion_type",
          "targetHeader": "return_completion_type",
          "required": false,
          "type": "text",
          "example": "Completed"
        },
        {
          "sourceHeader": "primary_pv_output",
          "targetHeader": "primary_pv_output",
          "required": false,
          "type": "text",
          "example": "PASS"
        },
        {
          "sourceHeader": "detailed_pv_output",
          "targetHeader": "detailed_pv_output",
          "required": false,
          "type": "text",
          "example": "No damage"
        },
        {
          "sourceHeader": "final_condition_of_returned_product",
          "targetHeader": "final_condition",
          "required": false,
          "type": "text",
          "example": "Good"
        },
        {
          "sourceHeader": "tech_visit_sla",
          "targetHeader": "tech_visit_sla",
          "required": false,
          "type": "text",
          "example": ""
        },
        {
          "sourceHeader": "tech_visit_by_date",
          "targetHeader": "tech_visit_by_date",
          "required": false,
          "type": "date",
          "example": ""
        },
        {
          "sourceHeader": "tech_visit_completion_datetime",
          "targetHeader": "tech_visit_completion_datetime",
          "required": false,
          "type": "text",
          "example": ""
        },
        {
          "sourceHeader": "tech_visit_completion_breach",
          "targetHeader": "tech_visit_completion_breach",
          "required": false,
          "type": "text",
          "example": ""
        },
        {
          "sourceHeader": "return_completion_sla",
          "targetHeader": "return_completion_sla",
          "required": false,
          "type": "text",
          "example": ""
        },
        {
          "sourceHeader": "return_complete_by_date",
          "targetHeader": "return_complete_by_date",
          "required": false,
          "type": "date",
          "example": "2026-04-18"
        },
        {
          "sourceHeader": "return_completion_date",
          "targetHeader": "return_completion_date",
          "required": false,
          "type": "date",
          "example": ""
        },
        {
          "sourceHeader": "return_completion_breach",
          "targetHeader": "return_completion_breach",
          "required": false,
          "type": "text",
          "example": ""
        },
        {
          "sourceHeader": "return_cancellation_date",
          "targetHeader": "return_cancellation_date",
          "required": false,
          "type": "date",
          "example": ""
        },
        {
          "sourceHeader": "return_cancellation_reason",
          "targetHeader": "return_cancellation_reason",
          "required": false,
          "type": "text",
          "example": ""
        },
        {
          "sourceHeader": "(order_id column, RETURN_FIELDS only)",
          "targetHeader": "order_id",
          "required": false,
          "type": "text",
          "example": "OD12345678901"
        },
        {
          "sourceHeader": "(blank order_item_id + present return_id)",
          "targetHeader": "order_item_id = RET_<return_id>",
          "required": false,
          "type": "text",
          "example": "RET_RET001"
        }
      ],
      "fieldMapNote": {
        "en": "A row needs return_id or order_item_id — at least one of the two. A row with neither is skipped; a row with return_id only is saved under a RET_… key with no linked order.",
        "hi": "एक row के लिए return_id या order_item_id चाहिए — दोनों में से कम से कम एक। दोनों न हों तो row छूट जाती है; सिर्फ़ return_id हो तो रिटर्न RET_… key से सेव होता है, बिना जुड़े ऑर्डर के।"
      },
      "fixtures": {
        "ordersRows": [],
        "returnsRows": [
          {
            "_case": "matched",
            "return_id": "RET001",
            "order_item_id": "123456789012345678",
            "fulfilment_type": "FBF",
            "return_requested_date": "2026-04-10",
            "return_approval_date": "2026-04-11",
            "return_status": "Completed",
            "return_reason": "Size issue",
            "return_sub_reason": "Too large",
            "return_type": "customer_return",
            "return_result": "Approved",
            "return_expectation": "Refund",
            "reverse_logistics_tracking_id": "RL123456",
            "sku": "SKU-TEE-BLK-M",
            "fsn": "FSNABC0001",
            "product_title": "Black Tee M",
            "quantity": "1",
            "_note": "order_item_id matches fixtures.orders[0]; synthetic, adapted from TEMPLATE_SAMPLES.returns[0] upload.js:111"
          },
          {
            "_case": "unmatched RET_ fallback",
            "return_id": "RETX999",
            "order_item_id": "",
            "fulfilment_type": "FBF",
            "return_requested_date": "2026-04-12",
            "return_approval_date": "2026-04-13",
            "return_status": "Completed",
            "return_reason": "DAMAGED PRODUCT",
            "quantity": "1",
            "_note": "blank order_item_id + return_id -> parser synthesises order_item_id RET_RETX999 (upload.js:776-778), which matches no order downstream"
          }
        ],
        "paymentSheets": []
      },
      "remarksExample": {
        "en": "Nov 2026 returns batch — Returns report downloaded 12 Dec 2026, requested 1 Nov 2026 to 30 Nov 2026.",
        "hi": "Nov 2026 रिटर्न्स बैच — Returns रिपोर्ट डाउनलोड 12 Dec 2026, माँग 1 Nov 2026 से 30 Nov 2026।"
      },
      "coverageNote": {
        "en": "Coverage shows the stored return requested dates across all history, not just this batch. After uploading, the range on Uploads should include your From/To dates.",
        "hi": "कवरेज पूरे इतिहास की सेव रिटर्न डेट्स दिखाता है, सिर्फ़ यह बैच नहीं। अपलोड के बाद Uploads पर रेंज में आपकी From/To डेट्स आनी चाहिए।"
      },
      "downstream": {
        "en": {
          "page": "Return Analysis",
          "path": "/returns",
          "trace": "Open the return's Order Item ID — matched returns show their order; RET_… keys have no order row."
        },
        "hi": {
          "page": "Return Analysis",
          "path": "/returns",
          "trace": "रिटर्न का Order Item ID खोलें — मैच किए रिटर्न अपना ऑर्डर दिखाते हैं; RET_… key का कोई ऑर्डर नहीं होता।"
        }
      }
    },
    {
      "key": "payment",
      "label": "Payment Data Upload",
      "dataset": "fk-settlement",
      "datasetLabel": "FK settlement report",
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
            "extra": "",
            "detail": "seller.flipkart.com पर Flipkart Seller Hub खोलें और sign in करें। Desktop code में यही address portalSession.js में Flipkart manual login URL के रूप में उपयोग होता है।",
            "watchOut": "Reports खोजने से पहले सुनिश्चित करें कि आप sign in हैं और seller dashboard पर हैं।"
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
            "extra": "",
            "detail": "Seller Hub में Reports खोलें। यह payment data के लिए workbook portal path का दूसरा पड़ाव है।",
            "watchOut": "dashboard shortcut से report न माँगें। Reports वाले रास्ते से जाएँ ताकि आप Report Center में पहुँचें।"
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
            "extra": "",
            "detail": "Report Center खोलें, जहाँ माँगी गई reports संभाली और download की जाती हैं। payment portal path यहाँ से आगे Request New Report तक जाता है।",
            "watchOut": "आपको नई माँगी गई Settled Transactions report चाहिए, list में कोई भी पुरानी download नहीं।"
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
            "extra": "",
            "detail": "Report Center में Request New Report चुनें। इस flow में एकवचन वाला शब्द उपयोग होता है, orders flow से अलग।",
            "watchOut": "यदि portal में शब्द अलग दिखे, तो रुककर जाँचें कि आप अब भी नई report माँग रहे हैं, पुरानी report download नहीं कर रहे।"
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
            "extra": "",
            "detail": "Settled Transactions चुनें, यही इस flow के portal path के अंत में दिया गया report type है। यही इस upload के लिए payment या settlement data है।",
            "watchOut": "sales या fulfillment report चुनने से payment upload के लिए गलत file download होगी।"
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
            "extra": "",
            "detail": "जिस महीने का upload कर रहे हैं, उसकी date range चुनें। Workbook इस flow के लिए date range को महीना ही बताता है।",
            "watchOut": "गलत dates चुनने से गलत अवधि के settled transactions load होंगे, इसलिए submit करने से पहले range फिर से पढ़कर जाँचें।"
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
            "extra": "",
            "detail": "उस date range के लिए request submit करें। submit करने के बाद, Settled Transactions report ही अगली download करने वाली बनेगी।",
            "watchOut": "ग़लती से पुरानी settlement file download न करें। पहले submit करें, फिर नई report download करें।"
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
            "extra": "",
            "detail": "जो Settled Transactions file आपने अभी submit की है, उसे download करें। इसे ऐसी जगह save करें जहाँ वह नीचे ReconCentral upload के लिए फिर से मिल जाए।",
            "watchOut": "जाँचें कि file चुने गए महीने की settlement download है, sales या returns report नहीं।"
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
            "extra": "",
            "detail": "Workbook में download की गई file को ReconCentral में upload करने की बात यहाँ दी गई है, आगे आने वाले navigation steps से पहले। file को नीचे Upload step के लिए तैयार रखें।",
            "watchOut": "यह step workbook क्रम में बहुत जल्दी दिखता है। नीचे दिए गए Go to ReconCentral steps से पहले upload करने की कोशिश न करें।"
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
            "extra": "",
            "detail": "अपने browser में ReconCentral पर जाएँ। download की गई settlement file आप उसकी Uploads page से upload करेंगे।",
            "watchOut": "sign in किए गए उसी ReconCentral ऐप का उपयोग करें जिसमें आप आमतौर पर upload करते हैं, किसी दूसरे page या report का नहीं।"
          }
        },
        {
          "step": "Data & Setup",
          "tool": "ReconCentral",
          "detail": "Open Data and Setup, then Uploads. UploadPage.jsx is titled Upload Data and starts with Select dataset type.",
          "watchOut": "The Data and Setup wording is not printed on UploadPage.jsx itself, so follow the app navigation to Uploads.",
          "hi": {
            "step": "Data & Setup",
            "note": "",
            "extra": "",
            "detail": "Data and Setup खोलें, फिर Uploads पर जाएँ। UploadPage.jsx का शीर्षक Upload Data है और यह Select dataset type से शुरू होता है।",
            "watchOut": "Data and Setup शब्द UploadPage.jsx पर खुद नहीं छपा है, इसलिए ऐप के navigation से Uploads तक जाएँ।"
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
            "extra": "",
            "detail": "Uploads page पर marketplace buttons में से Flipkart पर click करें। UploadPage.jsx में यह बटन Flipkart नाम से दिया गया है।",
            "watchOut": "दूसरा marketplace चुनने से dataset choices बदल जाएँगी और file गलत marketplace में upload हो जाएगी।"
          }
        },
        {
          "step": "Choose file type: FK Settlement Reports",
          "tool": "ReconCentral",
          "detail": "Choose the settlement file type. The workbook step says FK Settlement Reports, and the dataset button on UploadPage.jsx reads FK settlement report, singular.",
          "watchOut": "Choosing Sales / orders or Returns loads the settlement file as the wrong kind of data.",
          "hi": {
            "step": "फ़ाइल का प्रकार चुनें: FK Settlement Reports",
            "note": "",
            "extra": "",
            "detail": "settlement file type चुनें। Workbook step में FK Settlement Reports लिखा है, और UploadPage.jsx पर dataset बटन FK settlement report पढ़ा जाता है, एकवचन में।",
            "watchOut": "Sales / orders या Returns चुनने से settlement file गलत तरह के data के रूप में load हो जाएगी।"
          }
        },
        {
          "step": "Upload",
          "tool": "ReconCentral",
          "detail": "Drop the downloaded settlement file into the drop area. FK settlement then shows a Ready to upload panel where you upload all sheets at once or one sheet at a time.",
          "watchOut": "Do not leave the panel before the sheets finish. The panel shows per-sheet progress while it runs.",
          "hi": {
            "step": "अपलोड करें",
            "note": "",
            "extra": "",
            "detail": "download की गई settlement file को drop area में डालें। FK settlement के बाद Ready to upload panel दिखेगा, जहाँ आप सभी sheets एक साथ या एक-एक करके upload करेंगे।",
            "watchOut": "sheets के खत्म होने से पहले panel न छोड़ें। जब तक यह चल रहा है, panel हर sheet की progress दिखाता है।"
          }
        },
        {
          "step": "Done",
          "tool": "ReconCentral",
          "detail": "Wait until the result confirms the rows are saved for every sheet you uploaded. If you upload sheets one at a time, repeat this check for each sheet before treating the settlement as complete.",
          "watchOut": "Closing or retrying early can start the same settlement upload again. Wait for Done or an error first.",
          "hi": {
            "step": "हो गया",
            "note": "",
            "extra": "",
            "detail": "Result में rows save होने की पुष्टि होने तक प्रतीक्षा करें। अगर आप sheets एक-एक करके upload कर रहे हैं, तो settlement को पूरा मानने से पहले हर sheet के लिए यह पुष्टि दोहराएँ।",
            "watchOut": "जल्दी बंद करने या फिर कोशिश करने से वही settlement upload फिर शुरू हो सकता है। पहले Done या error का इंतज़ार करें।"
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
            "extra": "",
            "detail": "सफल upload के बाद, Remarks में upload का महीना लिखें और save करें। UploadPage.jsx सफल upload के बाद यह remark box दिखाता है।",
            "watchOut": "Remarks में महीना न लिखने से, अलग-अलग महीनों के settlement batches को अलग पहचानना मुश्किल होगा।"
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
      ],
      "checklist": {
        "en": {
          "report": "Settled Transactions — Payment Reports tab (Request New Reports → Payment Reports → Settled Transactions)",
          "format": "Seller Hub workbook as-is · sheets Orders, Non_Order_SPF, Storage_Recall, Ads, Google Ads Services · headers on row 2",
          "dateBasis": "Payment Date — the portal Select Date Range",
          "access": "Seller Hub sign-in + ReconCentral operator account",
          "destination": "Uploads → Flipkart → FK settlement report, then Payment Check (/payments)"
        },
        "hi": {
          "report": "Settled Transactions — पेमेंट रिपोर्ट्स टैब",
          "format": "Seller Hub वर्कबुक जैसी है वैसी · शीट्स Orders, Non_Order_SPF, Storage_Recall, Ads, Google Ads Services · हेडर row 2 पर",
          "dateBasis": "पेमेंट डेट — पोर्टल Select Date Range",
          "access": "Seller Hub लॉगिन + ReconCentral ऑपरेटर अकाउंट",
          "destination": "Uploads → Flipkart → FK settlement report, फिर Payment Check (/payments)"
        }
      },
      "fileChecks": {
        "en": [
          "Only the five named sheets are read; other sheets in the workbook are ignored.",
          "Headers are on the second row — never delete the first row of the file.",
          "One malformed row can hold back its whole NEFT batch."
        ],
        "hi": [
          "केवल पाँच नाम वाली शीट्स पढ़ी जाती हैं; बाकी शीट्स छोड़ी जाती हैं।",
          "हेडर दूसरी row पर है — फ़ाइल की पहली row कभी न हटाएँ।",
          "एक खराब row पूरे NEFT बैच को रोक सकती है।"
        ]
      },
      "fieldMap": [
        {
          "sourceHeader": "Orders: NEFT ID",
          "targetHeader": "fk_settlement_orders.neft_id",
          "required": true,
          "type": "text",
          "example": "NEFT240401001"
        },
        {
          "sourceHeader": "Orders: Payment Date",
          "targetHeader": "fk_settlement_orders.payment_date",
          "required": true,
          "type": "date",
          "example": "2026-04-15"
        },
        {
          "sourceHeader": "Orders: Bank Settlement Value (Rs.) \\n= SUM(J:R)",
          "targetHeader": "fk_settlement_orders.bank_settlement",
          "required": true,
          "type": "decimal",
          "example": "650.00"
        },
        {
          "sourceHeader": "Orders: Order ID",
          "targetHeader": "fk_settlement_orders.order_id",
          "required": true,
          "type": "text",
          "example": "OD12345678901"
        },
        {
          "sourceHeader": "Orders: Order item ID",
          "targetHeader": "fk_settlement_orders.order_item_id",
          "required": true,
          "type": "text",
          "example": "123456789012345678"
        },
        {
          "sourceHeader": "Orders: Sale Amount (Rs.)",
          "targetHeader": "fk_settlement_orders.sale_amount",
          "required": true,
          "type": "decimal",
          "example": "899.00"
        },
        {
          "sourceHeader": "Non_Order_SPF: (prefix neft_id)",
          "targetHeader": "fk_spf_claims.neft_id",
          "required": true,
          "type": "text",
          "example": "0"
        },
        {
          "sourceHeader": "Non_Order_SPF: (prefix claim_id)",
          "targetHeader": "fk_spf_claims.claim_id",
          "required": true,
          "type": "text",
          "example": "0"
        },
        {
          "sourceHeader": "Storage_Recall: (prefix neft_id)",
          "targetHeader": "fk_storage_recall.neft_id",
          "required": true,
          "type": "text",
          "example": "0"
        },
        {
          "sourceHeader": "Ads: (prefix neft_id)",
          "targetHeader": "fk_ads.neft_id",
          "required": true,
          "type": "text",
          "example": "0"
        },
        {
          "sourceHeader": "Google Ads Services: (prefix neft_id)",
          "targetHeader": "fk_google_ads.neft_id",
          "required": true,
          "type": "text",
          "example": "0"
        }
      ],
      "fieldMapNote": {
        "en": "Required Orders-sheet columns shown. The importer also reads the fee columns and the Non_Order_SPF, Storage_Recall, Ads and Google Ads Services sheets — upload the Seller Hub workbook as-is.",
        "hi": "Orders शीट के ज़रूरी कॉलम दिखाए गए हैं। इंपोर्टर फ़ीस कॉलम और बाकी शीट्स भी पढ़ता है — Seller Hub वर्कबुक जैसी है वैसी अपलोड करें।"
      },
      "fixtures": {
        "ordersRows": [],
        "returnsRows": [],
        "paymentSheets": [
          {
            "sheet": "Orders",
            "sheetKey": "orders",
            "targetTable": "fk_settlement_orders",
            "replacementKey": "neft_id (delete+insert in one transaction)",
            "row": {
              "NEFT ID": "NEFT240401001",
              "Payment Date": "2026-04-15",
              "Bank Settlement Value (Rs.)": "650.00",
              "Order ID": "OD12345678901",
              "Order item ID": "123456789012345678",
              "Sale Amount (Rs.)": "899.00",
              "Commission (Rs.)": "107.88"
            }
          },
          {
            "sheet": "Non_Order_SPF",
            "sheetKey": "spf",
            "targetTable": "fk_spf_claims",
            "replacementKey": "neft_id; UNIQUE(claim_id, neft_id)",
            "row": {
              "NEFT ID": "NEFT240401001",
              "Claim ID": "SPF-CLAIM-001",
              "Order Item ID": "123456789012345678",
              "Settlement Value": "450.00"
            }
          },
          {
            "sheet": "Storage_Recall",
            "sheetKey": "storage",
            "targetTable": "fk_storage_recall",
            "replacementKey": "neft_id",
            "row": {
              "NEFT ID": "NEFT240401001",
              "Payment Date": "2026-04-15",
              "Settlement Value": "-120.00",
              "Service Name": "Storage Fee"
            }
          },
          {
            "sheet": "Ads",
            "sheetKey": "ads",
            "targetTable": "fk_ads",
            "replacementKey": "neft_id",
            "row": {
              "NEFT ID": "NEFT240401001",
              "Payment Date": "2026-04-15",
              "Settlement Value": "-200.00",
              "Type": "Wallet Redeem"
            }
          },
          {
            "sheet": "Google Ads Services",
            "sheetKey": "google_ads",
            "targetTable": "fk_google_ads",
            "replacementKey": "neft_id",
            "row": {
              "NEFT ID": "NEFT240401001",
              "Payment Date": "2026-04-15",
              "Settlement Value": "-75.00",
              "Service Name": "Google Ads"
            }
          }
        ]
      },
      "remarksExample": {
        "en": "Nov 2026 settlement batch — Settled Transactions downloaded 12 Dec 2026, Payment Date 1 Nov 2026 to 30 Nov 2026 (NEFT cycles in file).",
        "hi": "Nov 2026 सेटलमेंट बैच — Settled Transactions डाउनलोड 12 Dec 2026, Payment Date 1 Nov 2026 से 30 Nov 2026 (NEFT साइकिल फ़ाइल में)।"
      },
      "coverageNote": {
        "en": "Coverage shows the stored Payment Dates across all history, not just this batch. After uploading, the range on Uploads should include your From/To dates.",
        "hi": "कवरेज पूरे इतिहास की सेव Payment Dates दिखाता है, सिर्फ़ यह बैच नहीं। अपलोड के बाद Uploads पर रेंज में आपकी From/To डेट्स आनी चाहिए।"
      },
      "downstream": {
        "en": {
          "page": "Payment Check",
          "path": "/payments",
          "trace": "Open the order's Order Item ID — settlement rows appear by NEFT cycle with their payment date."
        },
        "hi": {
          "page": "Payment Check",
          "path": "/payments",
          "trace": "ऑर्डर का Order Item ID खोलें — सेटलमेंट rows NEFT साइकिल के हिसाब से दिखेंगे।"
        }
      }
    }
  ],
  "lastUpdated": "12 Dec 2026"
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
    "Payment Data Upload": "Payment Data Upload",
    "Search steps…": "Search steps…",
    "No steps match your search": "No steps match your search",
    "Last updated:": "Last updated:",
    "Print / PDF": "Print / PDF",
    "Back": "Back",
    "Next": "Next",
    "Step": "Step",
    "Field map & example file": "Field map & example file",
    "File checks": "File checks",
    "Remarks example": "Remarks example",
    "Where the rows land": "Where the rows land",
    "Coverage": "Coverage",
    "Checklist": "Checklist",
    "Report": "Report",
    "Format": "Format",
    "Date basis": "Date basis",
    "Access": "Access",
    "Destination": "Destination",
    "Enlarge screenshot": "Enlarge screenshot",
    "Close": "Close",
    "Download from Seller Hub": "Download from Seller Hub",
    "Upload in ReconCentral": "Upload in ReconCentral",
    "Required": "Required",
    "Example value": "Example value",
    "Portal file header": "Portal file header",
    "ReconCentral field": "ReconCentral field",
    "Type": "Type"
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
    "Payment Data Upload": "पेमेंट डेटा अपलोड",
    "Search steps…": "Steps खोजें…",
    "No steps match your search": "आपकी खोज से कोई step match नहीं हुआ — खोज साफ़ करें",
    "Last updated:": "अंतिम update:",
    "Print / PDF": "Print / PDF",
    "Back": "पीछे",
    "Next": "आगे",
    "Step": "स्टेप",
    "Field map & example file": "फ़ील्ड मैप और उदाहरण फ़ाइल",
    "File checks": "फ़ाइल जांच",
    "Remarks example": "रिमार्क उदाहरण",
    "Where the rows land": "डेटा कहाँ जाता है",
    "Coverage": "कवरेज",
    "Checklist": "चेकलिस्ट",
    "Report": "रिपोर्ट",
    "Format": "फ़ॉर्मैट",
    "Date basis": "डेट का आधार",
    "Access": "पहुँच",
    "Destination": "गंतव्य",
    "Enlarge screenshot": "स्क्रीनशॉट बड़ा देखें",
    "Close": "बंद करें",
    "Download from Seller Hub": "Seller Hub से डाउनलोड",
    "Upload in ReconCentral": "ReconCentral में अपलोड",
    "Required": "ज़रूरी",
    "Example value": "उदाहरण मान",
    "Portal file header": "पोर्टल फ़ाइल हेडर",
    "ReconCentral field": "ReconCentral फ़ील्ड",
    "Type": "प्रकार"
  }
};
