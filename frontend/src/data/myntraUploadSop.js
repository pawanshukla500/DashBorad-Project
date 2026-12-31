// Myntra data-upload SOP for the two seller accounts VB (Seller ID 10708) and
// EJ (Seller ID 45833). Steps are grounded in the importers that read these
// files (backend/routes/myntraUpload.js for Order/Return Layout files and
// backend/routes/mpSettlement.js for the Invoice / payment file) and in the
// Uploads page text; portal screens were captured live from
// partnerportal.myntra.com (partners.myntrainfo.com) — see
// frontend/src/assets/sop/myntra/manifest.json for the button boxes.
// Unlike Flipkart, Myntra files upload exactly as downloaded: there is no
// template to fill. The Download template button only gives sample rows to
// compare headers against.
export const MYNTRA_UPLOAD_SOP = {
  "marketplace": "myntra",
  "label": "Myntra",
  "flows": [
    {
      "key": "orders",
      "label": "Order Data Upload",
      "labelHi": "ऑर्डर डेटा अपलोड",
      "dataset": "myntra-orders",
      "datasetLabel": "Sales / orders",
      "portalPath": ["Myntra Partner Portal", "Reports", "Operational Reports", "Seller_Orders_Report"],
      "portalPathHi": ["Myntra Partner Portal", "Reports", "Operational Reports", "Seller_Orders_Report"],
      "steps": [
        {
          "step": "Go to the Myntra Partner Portal and sign in",
          "tool": "Myntra Partner Portal",
          "detail": "Open partnerportal.myntra.com (it opens partners.myntrainfo.com) and sign in with the account you are uploading for. VB and EJ are separate logins: VB is Seller ID 10708, EJ is Seller ID 45833. Never upload one account's file while signed in or selected as the other.",
          "watchOut": "The file, the portal login and the ReconCentral selection must all be the same account. A mismatch is rejected with nothing saved.",
          "hi": { "step": "Myntra Partner Portal पर जाकर sign in करें", "detail": "partnerportal.myntra.com खोलें (यह partners.myntrainfo.com पर खुलता है) और उसी account से sign in करें जिसके लिए upload करना है। VB और EJ अलग logins हैं: VB का Seller ID 10708 है, EJ का 45833। एक account की file दूसरे account से कभी upload न करें।", "watchOut": "File, portal login और ReconCentral selection — तीनों एक ही account के होने चाहिए। mismatch होने पर कुछ भी save नहीं होता।" }
        },
        {
          "step": "Open Reports",
          "tool": "Myntra Partner Portal",
          "detail": "From the portal home, open Reports in the left menu. It expands to Operational Reports, Payment Reports and Stock Movement Report. Orders and returns live under Operational Reports; payment documents live under Payment Reports and Payments.",
          "watchOut": "Download the report file itself, not an order-detail screen. Only the report file carries the Order Layout columns the importer checks.",
          "hi": { "step": "Reports खोलें", "detail": "Portal home से left menu में Reports खोलें। यह Operational Reports, Payment Reports और Stock Movement Report में खुलता है। Orders और returns Operational Reports के नीचे हैं; payment documents Payment Reports और Payments के नीचे हैं।", "watchOut": "Report file ही download करें, कोई order-detail screen नहीं। Importer जिन Order Layout columns को जाँचता है, वे सिर्फ़ report file में होते हैं।" }
        },
        {
          "step": "Open Operational Reports and pick Seller_Orders_Report",
          "tool": "Myntra Partner Portal",
          "detail": "Open Operational Reports (Understand your Inventory, Listing, Return and Order reports). In the REPORT dropdown pick Seller_Orders_Report — that is the Myntra Order Layout file: one row per Order Line ID, with Order Release ID as the order ID. Set STORE and PARTNER TYPE (PPMP) if the page asks. Do not pick an MDirect or SJIT report for a normal seller upload.",
          "watchOut": "Picking Seller_Returns_Report or a payment report here downloads the wrong layout, and the upload stops on missing Order Layout columns.",
          "hi": { "step": "Operational Reports खोलकर Seller_Orders_Report चुनें", "detail": "Operational Reports खोलें (Understand your Inventory, Listing, Return and Order reports)। REPORT dropdown में Seller_Orders_Report चुनें — यही Myntra Order Layout file है: हर row एक Order Line ID की, और Order Release ID ही order ID है। Page माँगे तो STORE और PARTNER TYPE (PPMP) चुनें। Normal seller upload के लिए MDirect या SJIT report न चुनें।", "watchOut": "यहाँ Seller_Returns_Report या payment report चुनने से गलत layout download होगा, और upload Order Layout columns न मिलने पर रुक जाएगा।" }
        },
        {
          "step": "Select the date range for this upload",
          "tool": "Myntra Partner Portal",
          "detail": "In DATE RANGE, set the From and To dates (YYYY-MM-DD) for the period you are uploading, monthly or weekly. The order file is read on its Created On (order created) date, so cover the orders you want to load and note the From/To dates for the Remarks step at the end.",
          "watchOut": "Wrong dates load the wrong month's orders. Overlapping an earlier range is safe (rows update in place), but a missed range leaves orders unsettled-looking later.",
          "hi": { "step": "इस upload की date range चुनें", "detail": "DATE RANGE में उस period की From और To dates (YYYY-MM-DD) डालें जिसका upload करना है — महीनेवार या साप्ताहिक। Order file उसकी Created On (order created) date पर पढ़ी जाती है, इसलिए वे orders कवर करें जो load करने हैं, और अंत में Remarks के लिए From/To dates नोट कर लें।", "watchOut": "गलत dates से गलत महीने के orders आ जाएँगे। पहले की range दोहराना सुरक्षित है (rows वहीं update होती हैं), लेकिन range छूटने से orders बाद में unsettled जैसे दिखेंगे।" }
        },
        {
          "step": "Generate the report, then download it when COMPLETED",
          "tool": "Myntra Partner Portal",
          "detail": "Click GENERATE REPORT. The new row appears in the report list below; wait until its Status is COMPLETED, then click its DOWNLOAD link. Keep the downloaded file as it is — Myntra files upload exactly as downloaded, with headers on row 1 of the first sheet.",
          "watchOut": "Do not rename columns, delete rows or re-save the file from Excel before the checks below. An edited file can turn 18-digit IDs into rounded numbers.",
          "hi": { "step": "Report generate करें, COMPLETED होने पर download करें", "detail": "GENERATE REPORT दबाएँ। नई row नीचे report list में आएगी; उसका Status COMPLETED होने का इंतज़ार करें, फिर उसका DOWNLOAD link दबाएँ। Downloaded file जैसी है वैसी रखें — Myntra files बिल्कुल वैसी ही upload होती हैं, headers पहली sheet की row 1 पर रहते हैं।", "watchOut": "नीचे की जाँचों से पहले columns के नाम न बदलें, rows न हटाएँ और file को Excel से दोबारा save न करें। Edited file में 18-digit IDs rounded numbers बन सकते हैं।" }
        },
        {
          "step": "Check the file headers before uploading",
          "tool": "Excel",
          "detail": "Open the file only to look, not to edit. Row 1 must be the headers, and the Order Layout columns must include Seller ID, Order Release ID, Order Line ID, PO Type, Created On and Final Amount. The upload refuses a file without the Order Release ID, Order Line ID, PO Type or Created On column and names what is missing. A row without a Final Amount is skipped.",
          "watchOut": "If a required column is missing, re-download the Order Report. Do not add or rename a column by hand to make it fit.",
          "hi": { "step": "Upload से पहले file headers जाँचें", "detail": "File सिर्फ़ देखने के लिए खोलें, edit करने के लिए नहीं। Row 1 पर headers होने चाहिए, और Order Layout columns में Seller ID, Order Release ID, Order Line ID, PO Type, Created On और Final Amount होना चाहिए। जिस file में Order Release ID, Order Line ID, PO Type या Created On column न हो, upload उसे रोक देता है और missing column का नाम बताता है। जिस row में Final Amount न हो, वह skip होती है।", "watchOut": "कोई ज़रूरी column न मिले तो Order Report दोबारा download करें। Fit करने के लिए column हाथ से जोड़ें या नाम न बदलें।" }
        },
        {
          "step": "Check every Seller ID matches the account",
          "tool": "Excel",
          "detail": "Check the Seller ID column: every row must be 10708 for a VB upload or 45833 for an EJ upload. The importer checks every row before saving anything, and one wrong Seller ID rejects the whole file with zero rows saved. A blank Seller ID is not caught: that row is saved under the account you selected, so look for blanks yourself.",
          "watchOut": "A VB file under the EJ selection (or the reverse) is the most common Myntra mistake. The error message tells you which account the file belongs to — switch the selection, do not edit the IDs.",
          "hi": { "step": "जाँचें कि हर Seller ID account से match करता है", "detail": "Seller ID column जाँचें: VB upload के लिए हर row में 10708, EJ upload के लिए हर row में 45833 होना चाहिए। Importer कुछ भी save करने से पहले हर row जाँचता है, और एक भी गलत Seller ID पूरी file को रोक देता है — एक भी row save नहीं होती। खाली Seller ID पकड़ा नहीं जाता: वह row चुने गए account में save हो जाती है, इसलिए खाली Seller ID खुद जाँचें।", "watchOut": "EJ selection के नीचे VB file (या उल्टा) सबसे आम Myntra गलती है। Error message बताता है कि file किस account की है — selection बदलें, IDs edit न करें।" }
        },
        {
          "step": "Keep rows whose tracking number is blank",
          "tool": "Excel",
          "detail": "Do not delete rows with a blank Order Tracking Number. In ReconCentral those rows are orders cancelled before dispatch: the order is saved as Cancelled with Courier Return, and a Cancel Before Dispached return is created for it automatically.",
          "watchOut": "Deleting blank-tracking rows removes real cancellations, so cancelled orders later look missing instead of cancelled.",
          "hi": { "step": "जिन rows का tracking number खाली है, उन्हें रखें", "detail": "Order Tracking Number खाली वाली rows न हटाएँ। ReconCentral में वे rows dispatch से पहले cancelled orders हैं: order Cancelled और Courier Return के रूप में save होता है, और उसके लिए Cancel Before Dispached return अपने आप बन जाता है।", "watchOut": "Blank-tracking rows हटाने से असली cancellations मिट जाएँगे, और cancelled orders बाद में cancelled की जगह missing दिखेंगे।" }
        },
        {
          "step": "Go to ReconCentral → Data & Setup → Uploads",
          "tool": "ReconCentral",
          "detail": "In ReconCentral, open Data & Setup → Uploads (Upload Data). Myntra files are uploaded only here; other pages link to this page instead of uploading Myntra files themselves.",
          "watchOut": "Use the Uploads page for this file. Uploading from any other screen is not possible for Myntra layouts.",
          "hi": { "step": "ReconCentral → Data & Setup → Uploads पर जाएँ", "detail": "ReconCentral में Data & Setup → Uploads (Upload Data) खोलें। Myntra files सिर्फ़ यहीं upload होती हैं; दूसरे pages Myntra files खुद upload नहीं करते, वे यहीं link देते हैं।", "watchOut": "इस file के लिए Uploads page का उपयोग करें। Myntra layouts किसी दूसरी screen से upload नहीं होते।" }
        },
        {
          "step": "Select the same Myntra account as the file",
          "tool": "ReconCentral",
          "detail": "Under Select dataset type, click Myntra (VB) for a Seller ID 10708 file or Myntra (EJ) for a Seller ID 45833 file. The selected account is stored on every row and can never mix with the other Myntra account.",
          "watchOut": "Stop here if the account does not match the file's Seller ID. The upload will reject the whole file, so fix the selection first.",
          "hi": { "step": "File वाला ही Myntra account चुनें", "detail": "Select dataset type के नीचे, Seller ID 10708 वाली file के लिए Myntra (VB) और Seller ID 45833 वाली file के लिए Myntra (EJ) चुनें। चुना गया account हर row पर save होता है और दूसरे Myntra account के साथ कभी mix नहीं होता।", "watchOut": "Account file के Seller ID से match न करे तो यहीं रुकें। Upload पूरी file रोक देगा, इसलिए पहले selection ठीक करें।" }
        },
        {
          "step": "Select Sales / orders",
          "tool": "ReconCentral",
          "detail": "Choose the Sales / orders dataset. Its button on the Uploads page reads Sales / orders, and its note says Myntra Order Layout only, with Order Release ID stored as the order ID and Order Line ID as the order item ID (PPMP is Non-FBM; other PO types are FBM). You may click Download template (with 2–3 sample rows) only to compare headers — upload the portal file as downloaded, never retyped into the template.",
          "watchOut": "Choosing Returns or Invoice / payment loads this orders file as the wrong kind of data and the upload stops on its layout check.",
          "hi": { "step": "Sales / orders चुनें", "detail": "Sales / orders dataset चुनें। Uploads page पर इसका बटन Sales / orders पढ़ा जाता है, और इसके note में लिखा है कि यह सिर्फ़ Myntra Order Layout के लिए है — Order Release ID order ID के रूप में और Order Line ID order item ID के रूप में save होता है (PPMP Non-FBM है; बाकी PO types FBM)। Download template (with 2–3 sample rows) सिर्फ़ headers मिलाने के लिए दबा सकते हैं — portal file जैसी download हुई वैसी ही upload करें, template में दोबारा भरकर कभी नहीं।", "watchOut": "Returns या Invoice / payment चुनने से यह orders file गलत तरह के data के रूप में load होगी और upload उसके layout check पर रुक जाएगा।" }
        },
        {
          "step": "Drop the Order Report file and wait for the result",
          "tool": "ReconCentral",
          "detail": "Drop the file on Drag & drop your file here, or click to browse. The upload starts on its own (Processing file), then shows the result: how many rows were saved and how many were skipped. Check the Already uploaded banner first if it appears — it names the last file loaded for this account and dataset.",
          "watchOut": "Do not drop the same file again while it is still processing. A wrong-account file fails here with the Seller ID message and saves nothing.",
          "hi": { "step": "Order Report file डालें और result का इंतज़ार करें", "detail": "File को Drag & drop your file here पर डालें, या click करके browse करें। Upload अपने आप शुरू होता है (Processing file), फिर result दिखता है: कितनी rows save हुईं और कितनी skipped। Already uploaded banner दिखे तो पहले उसे जाँचें — वह इस account और dataset के लिए load हुई आखिरी file का नाम बताता है।", "watchOut": "जब तक upload processing में है, वही file दोबारा न डालें। Wrong-account file यहाँ Seller ID वाले message के साथ fail होती है और कुछ save नहीं करती।" }
        },
        {
          "step": "Read skipped rows, fix the file and re-upload if needed",
          "tool": "ReconCentral",
          "detail": "If rows were skipped, read each reason before retrying: a missing Order Line ID or Order Release ID, an invalid date or amount, or the same Order Line ID twice in one file. Correct the source file (or re-download it) and upload it again; re-uploading updates the same Order Line ID in place.",
          "watchOut": "Never edit Seller IDs or ID columns by hand to force a row in. Fix the selection or re-download the report instead.",
          "hi": { "step": "Skipped rows पढ़ें, file ठीक करें और ज़रूरत हो तो दोबारा upload करें", "detail": "Rows skipped हुई हों तो दोबारा कोशिश से पहले हर reason पढ़ें: Order Line ID या Order Release ID न होना, invalid date या amount, या एक ही file में एक ही Order Line ID दो बार। Source file ठीक करें (या दोबारा download करें) और फिर upload करें; दोबारा upload वही Order Line ID वहीं update करता है।", "watchOut": "किसी row को ज़बरदस्ती डालने के लिए Seller ID या ID columns हाथ से कभी न बदलें। उसकी जगह selection ठीक करें या report दोबारा download करें।" }
        },
        {
          "step": "Mention the upload month and dates in Remarks",
          "tool": "ReconCentral",
          "detail": "After a successful upload, write the batch in the remark box (Add a remark for this upload (optional)) and Save it, naming the account, the source report and the From/To dates you selected on the portal, for example: VB Nov 2026 orders batch — Order Report, Created On 1 Nov 2026 to 30 Nov 2026.",
          "watchOut": "Skipping the remark makes this batch hard to tell apart from the next month's upload in history, including which account it belonged to.",
          "hi": { "step": "Remarks में upload का महीना और dates लिखें", "detail": "सफल upload के बाद remark box (Add a remark for this upload (optional)) में batch लिखकर Save करें — account, source report और portal पर चुनी From/To dates के साथ, उदाहरण: VB Nov 2026 orders batch — Order Report, Created On 1 Nov 2026 से 30 Nov 2026।", "watchOut": "Remark छोड़ने से history में इस batch को अगले महीने के upload से अलग पहचानना मुश्किल होगा, यह भी कि यह किस account का था।" }
        },
        {
          "step": "Verify the orders in Sales Analysis",
          "tool": "ReconCentral",
          "detail": "Open Sales Analysis (/sales) and search an Order Release ID or Order Line ID from the file, then open its order drawer. The order should show its brand, article type (category), seller price and lifecycle status; payment figures appear only after the Invoice / payment upload links by Order Line ID.",
          "watchOut": "If the order is missing, check the upload history for this account first — an EJ upload never appears under VB, and the reverse.",
          "hi": { "step": "Sales Analysis में orders जाँचें", "detail": "Sales Analysis (/sales) खोलें और file का कोई Order Release ID या Order Line ID खोजें, फिर उसका order drawer खोलें। Order में उसका brand, article type (category), seller price और lifecycle status दिखना चाहिए; payment के आँकड़े Invoice / payment upload के Order Line ID से जुड़ने के बाद ही आते हैं।", "watchOut": "Order न मिले तो पहले इस account की upload history जाँचें — EJ upload कभी VB के नीचे नहीं दिखता, और उल्टा भी।" }
        }
      ],
      "checklist": {
        "en": { "report": "Seller_Orders_Report (Myntra Order Layout) — Reports → Operational Reports → REPORT → GENERATE REPORT → DOWNLOAD", "format": ".xlsx, .xls or .csv · max 50 MB · first sheet · row 1 = headers · upload as downloaded (no template to fill)", "dateBasis": "Created On (order created date) — use the same From/To you record in Remarks", "access": "Partner Portal sign-in for the same account (VB 10708 / EJ 45833) + ReconCentral operator account", "destination": "Uploads → Myntra (VB / EJ) → Sales / orders, then Sales Analysis (/sales)" },
        "hi": { "report": "Seller_Orders_Report (Myntra Order Layout) — Reports → Operational Reports → REPORT → GENERATE REPORT → DOWNLOAD", "format": ".xlsx, .xls या .csv · अधिकतम 50 MB · पहली sheet · row 1 = headers · जैसी download हो वैसी upload (भरने वाला template नहीं)", "dateBasis": "Created On (order created date) — वही From/To जो Remarks में लिखें", "access": "उसी account का Partner Portal sign-in (VB 10708 / EJ 45833) + ReconCentral operator account", "destination": "Uploads → Myntra (VB / EJ) → Sales / orders, फिर Sales Analysis (/sales)" }
      },
      "fileChecks": {
        "en": ["Headers on row 1 of the first sheet; the file must be a Myntra Order Layout file (Order Release ID, Order Line ID, PO Type, Created On present).", "Every Seller ID equals the selected account (10708 VB / 45833 EJ) — one wrong row rejects the whole file, zero rows saved.", "One row per Order Line ID; re-uploading the same file updates those rows in place.", "Keep blank-tracking rows: they save as Cancelled / Courier Return with an automatic Cancel Before Dispached return."],
        "hi": ["पहली sheet की row 1 पर headers; file Myntra Order Layout की होनी चाहिए (Order Release ID, Order Line ID, PO Type, Created On मौजूद)।", "हर Seller ID चुने गए account के बराबर (10708 VB / 45833 EJ) — एक गलत row पूरी file रोक देती है, एक भी row save नहीं होती।", "हर Order Line ID के लिए एक row; वही file दोबारा upload करने से वे rows वहीं update होती हैं।", "Blank-tracking rows रखें: वे Cancelled / Courier Return के रूप में save होती हैं और Cancel Before Dispached return अपने आप बनता है।"]
      },
      "fieldMap": [
        { "sourceHeader": "seller id", "targetHeader": "seller_id (account guard)", "required": true, "type": "text", "example": "10708" },
        { "sourceHeader": "order release id", "targetHeader": "orders.order_id", "required": true, "type": "text", "example": "100019530457" },
        { "sourceHeader": "order line id", "targetHeader": "orders.order_item_id", "required": true, "type": "text", "example": "11074259318" },
        { "sourceHeader": "po_type", "targetHeader": "fulfilment_type (PPMP = Non-FBM, else FBM)", "required": true, "type": "text", "example": "PPMP" },
        { "sourceHeader": "created on", "targetHeader": "order_date", "required": true, "type": "date", "example": "2026-04-03" },
        { "sourceHeader": "seller sku code", "targetHeader": "sku", "required": false, "type": "text", "example": "B96-Himani-Bottle Green_M_KL" },
        { "sourceHeader": "myntra sku code", "targetHeader": "fsn", "required": false, "type": "text", "example": "KALNKRTA100518147" },
        { "sourceHeader": "brand", "targetHeader": "brand / brand_name", "required": false, "type": "text", "example": "KALINI" },
        { "sourceHeader": "article type", "targetHeader": "category", "required": false, "type": "text", "example": "Kurtas" },
        { "sourceHeader": "order tracking number", "targetHeader": "tracking_number (blank = Cancelled / Courier Return)", "required": false, "type": "text", "example": "MYSP1383140980" },
        { "sourceHeader": "final amount", "targetHeader": "final_amount in myntra_order_details; replaces seller price when that is empty or 0", "required": true, "type": "decimal", "example": "475" },
        { "sourceHeader": "seller price", "targetHeader": "final_invoice_amount, total_share_amount and my_share", "required": false, "type": "decimal", "example": "416" },
        { "sourceHeader": "city / state / zipcode", "targetHeader": "delivery_city / delivery_state / delivery_pincode", "required": false, "type": "text", "example": "Bareilly / UP / 243005" },
        { "sourceHeader": "delivered on / cancelled on / rto creation date", "targetHeader": "lifecycle dates in myntra_order_details", "required": false, "type": "date", "example": "2026-04-07" }
      ],
      "fieldMapNote": { "en": "Required columns are the layout check plus Seller ID and Final Amount. The full 46-column row is also kept in myntra_order_details with the raw source row, so no portal column is lost.", "hi": "ज़रूरी columns layout check के साथ Seller ID और Final Amount हैं। पूरी 46-column row raw source row के साथ myntra_order_details में भी रहती है, इसलिए कोई portal column नहीं खोता।" },
      "fixtures": {
        "ordersRows": [{ "seller id": "10708", "po_type": "PPMP", "order release id": "100019530457", "order line id": "11074259318", "created on": "2026-04-03", "seller sku code": "B96-Himani-Bottle Green_M_KL", "myntra sku code": "KALNKRTA100518147", "brand": "KALINI", "article type": "Kurtas", "order tracking number": "MYSP1383140980", "final amount": "475", "seller price": "416", "_note": "synthetic sample row from the Myntra Order template (backend/routes/myntraUpload.js)" }],
        "returnsRows": [],
        "paymentSheets": []
      },
      "remarksExample": { "en": "VB Nov 2026 orders batch — Order Report downloaded from Reports, Created On 1 Nov 2026 to 30 Nov 2026.", "hi": "VB Nov 2026 orders batch — Order Report Reports से download, Created On 1 Nov 2026 से 30 Nov 2026।" },
      "coverageNote": { "en": "Coverage shows the stored Created On range across all history for this account, not just this batch. After uploading, the range on Uploads should include your From/To dates.", "hi": "Coverage इस account के पूरे इतिहास की stored Created On range दिखाता है, सिर्फ़ यह batch नहीं। Upload के बाद Uploads पर range में आपकी From/To dates आनी चाहिए।" },
      "downstream": { "en": { "page": "Sales Analysis", "path": "/sales", "trace": "Search the Order Release ID or Order Line ID and open the order drawer." }, "hi": { "page": "Sales Analysis", "path": "/sales", "trace": "Order Release ID या Order Line ID खोजें और order drawer खोलें।" } }
    },
    {
      "key": "returns",
      "label": "Return Data Upload",
      "labelHi": "रिटर्न डेटा अपलोड",
      "dataset": "myntra-returns",
      "datasetLabel": "Returns",
      "portalPath": ["Myntra Partner Portal", "Reports", "Operational Reports", "Seller_Returns_Report"],
      "portalPathHi": ["Myntra Partner Portal", "Reports", "Operational Reports", "Seller_Returns_Report"],
      "steps": [
        {
          "step": "Sign in and open Reports → Operational Reports → Seller_Returns_Report",
          "tool": "Myntra Partner Portal",
          "detail": "Sign in to partnerportal.myntra.com with the same account as the orders you uploaded (VB Seller ID 10708 or EJ Seller ID 45833), open Reports → Operational Reports, and in the REPORT dropdown pick Seller_Returns_Report. That is the Myntra Return Layout file: each row links back by Order ID (the Order Release ID) and Order Line ID.",
          "watchOut": "Returns for the wrong account, or for orders never uploaded, cannot update the right orders. Upload the Seller_Orders_Report file for a new period before its returns file.",
          "hi": { "step": "Sign in करके Reports → Operational Reports → Seller_Returns_Report खोलें", "detail": "partnerportal.myntra.com पर उसी account से sign in करें जिसके orders upload किए थे (VB Seller ID 10708 या EJ Seller ID 45833), Reports → Operational Reports खोलें, और REPORT dropdown में Seller_Returns_Report चुनें। यही Myntra Return Layout file है: हर row Order ID (Order Release ID) और Order Line ID से वापस जुड़ती है।", "watchOut": "गलत account के returns, या जिन orders का upload ही नहीं हुआ उनके returns, सही orders को update नहीं कर पाएँगे। नए period के लिए उसकी returns file से पहले Seller_Orders_Report file upload करें।" }
        },
        {
          "step": "Select the date range, generate and download the returns file",
          "tool": "Myntra Partner Portal",
          "detail": "Set DATE RANGE for the return period, click GENERATE REPORT, wait until the new row's Status is COMPLETED, then click its DOWNLOAD link. Returns are read on the return created date (with the RTO date fallback below), so cover the full period in which returns were created, and note the From/To dates for Remarks.",
          "watchOut": "A short range misses late-created returns for orders already uploaded. When in doubt, overlap the previous range — re-uploads update the same Order Line ID in place.",
          "hi": { "step": "Date range चुनें, generate करें और returns file download करें", "detail": "Return period के लिए DATE RANGE डालें, GENERATE REPORT दबाएँ, नई row का Status COMPLETED होने का इंतज़ार करें, फिर उसका DOWNLOAD link दबाएँ। Returns return created date पर पढ़े जाते हैं (नीचे RTO date fallback के साथ), इसलिए वह पूरा period लें जिसमें returns बने, और Remarks के लिए From/To dates नोट करें।", "watchOut": "छोटी range से पहले upload हुए orders के देर से बने returns छूट जाएँगे। संदेह हो तो पिछली range दोहराएँ — दोबारा upload वही Order Line ID वहीं update करता है।" }
        },
        {
          "step": "Check the Return Layout headers and Seller IDs",
          "tool": "Excel",
          "detail": "Look at the file without editing it: row 1 must carry the Return Layout columns, including seller_id, order_id, order_line_id, type and return_created_date. Then check every seller_id is the selected account (10708 VB / 45833 EJ); one wrong row rejects the whole file with nothing saved.",
          "watchOut": "Do not rename columns or edit seller_id values to make the file fit. Re-download the Return Report for the correct account instead.",
          "hi": { "step": "Return Layout headers और Seller IDs जाँचें", "detail": "File को edit किए बिना देखें: row 1 पर Return Layout columns होने चाहिए, जिनमें seller_id, order_id, order_line_id, type और return_created_date शामिल हों। फिर जाँचें कि हर seller_id चुने गए account का है (10708 VB / 45833 EJ); एक गलत row पूरी file रोक देती है और कुछ save नहीं होता।", "watchOut": "File को fit करने के लिए columns के नाम या seller_id values न बदलें। उसकी जगह सही account के लिए Return Report दोबारा download करें।" }
        },
        {
          "step": "Leave 1970 or blank return dates as they are",
          "tool": "Excel",
          "detail": "Some rows carry a blank return_created_date or the 1970 placeholder date. Leave them: when the return date is blank or 1970, or the row type is RTO, ReconCentral uses order_rto_date as the return created date instead. Rows with neither date are skipped and reported.",
          "watchOut": "Typing a guessed return date invents data. If both dates are blank the row is skipped — fix it at the portal, not in Excel.",
          "hi": { "step": "1970 या खाली return dates जैसी हैं वैसी छोड़ें", "detail": "कुछ rows में return_created_date खाली या 1970 वाली placeholder date होती है। उन्हें छोड़ दें: return date खाली या 1970 हो, या row type RTO हो, तो ReconCentral उसकी जगह order_rto_date को return created date मानता है। जिन rows में दोनों dates नहीं हैं, वे skipped होती हैं और report होती हैं।", "watchOut": "अंदाज़ से return date लिखना data गढ़ना है। दोनों dates खाली हों तो row skip होगी — उसे Excel में नहीं, portal पर ठीक करें।" }
        },
        {
          "step": "Go to ReconCentral → Uploads and select the same account",
          "tool": "ReconCentral",
          "detail": "Open Data & Setup → Uploads, and under Select dataset type click the same Myntra account as the file: Myntra (VB) for Seller ID 10708 or Myntra (EJ) for Seller ID 45833. Returns join orders of the same account only.",
          "watchOut": "An EJ returns file under VB (or the reverse) fails the Seller ID check and saves nothing. Fix the selection, not the file.",
          "hi": { "step": "ReconCentral → Uploads जाकर वही account चुनें", "detail": "Data & Setup → Uploads खोलें, और Select dataset type के नीचे file वाला ही Myntra account चुनें: Seller ID 10708 के लिए Myntra (VB) या Seller ID 45833 के लिए Myntra (EJ)। Returns सिर्फ़ उसी account के orders से जुड़ते हैं।", "watchOut": "VB के नीचे EJ returns file (या उल्टा) Seller ID check पर fail होगी और कुछ save नहीं होगा। File नहीं, selection ठीक करें।" }
        },
        {
          "step": "Select Returns",
          "tool": "ReconCentral",
          "detail": "Choose the Returns dataset. Its note on the Uploads page says Myntra Return Layout only, linking by Return Order ID and Order Line ID to the uploaded order for the same selected Myntra account. Download template (with 2–3 sample rows) is only for comparing headers; upload the portal file as downloaded.",
          "watchOut": "Choosing Sales / orders or Invoice / payment here loads the returns file under the wrong layout check and it stops without saving.",
          "hi": { "step": "Returns चुनें", "detail": "Returns dataset चुनें। Uploads page पर इसके note में लिखा है कि यह सिर्फ़ Myntra Return Layout के लिए है, और Return Order ID व Order Line ID से उसी चुने गए Myntra account के uploaded order से जुड़ता है। Download template (with 2–3 sample rows) सिर्फ़ headers मिलाने के लिए है; portal file जैसी download हो वैसी upload करें।", "watchOut": "यहाँ Sales / orders या Invoice / payment चुनने से returns file गलत layout check के नीचे load होगी और बिना save हुए रुक जाएगी।" }
        },
        {
          "step": "Drop the Return Report file and read the result",
          "tool": "ReconCentral",
          "detail": "Drop the file on Drag & drop your file here. The upload starts on its own and ends with saved and skipped counts. Skips name their reason — a missing Order Line ID or Order ID, an invalid quantity, or no usable return date — so read them before retrying.",
          "watchOut": "Do not re-drop the file while Processing file is still showing. Wait for the result panel first.",
          "hi": { "step": "Return Report file डालें और result पढ़ें", "detail": "File को Drag & drop your file here पर डालें। Upload अपने आप शुरू होता है और saved व skipped counts के साथ खत्म होता है। Skips अपने reason के साथ आते हैं — Order Line ID या Order ID न होना, invalid quantity, या कोई usable return date न होना — इसलिए दोबारा कोशिश से पहले उन्हें पढ़ें।", "watchOut": "जब तक Processing file दिख रहा है, file दोबारा न डालें। पहले result panel का इंतज़ार करें।" }
        },
        {
          "step": "Mention the upload month and dates in Remarks",
          "tool": "ReconCentral",
          "detail": "Write the batch in the remark box (Add a remark for this upload (optional)) and Save it, naming the account and the return period, for example: VB Nov 2026 returns batch — Return Report, returns created 1 Nov 2026 to 30 Nov 2026.",
          "watchOut": "Without the account and period in the remark, a later returns batch for the other account is easy to confuse with this one.",
          "hi": { "step": "Remarks में upload का महीना और dates लिखें", "detail": "Remark box (Add a remark for this upload (optional)) में batch लिखकर Save करें — account और return period के साथ, उदाहरण: VB Nov 2026 returns batch — Return Report, returns created 1 Nov 2026 से 30 Nov 2026।", "watchOut": "Remark में account और period न हो तो बाद वाला दूसरे account का returns batch इससे आसानी से confuse होगा।" }
        },
        {
          "step": "Verify the returns in Returns and the order drawer",
          "tool": "ReconCentral",
          "detail": "Open Returns (/returns) and search an Order Line ID from the file, then open its order. A customer return moves the order to Return Orders; an RTO row shows RTO, and a Cancel Before Dispached return shows the order as Cancelled. Payment effects appear only after the Invoice / payment upload.",
          "watchOut": "If a return saved but its order did not change, the order was probably never uploaded for this account — upload the Order Report, then this returns file again.",
          "hi": { "step": "Returns और order drawer में returns जाँचें", "detail": "Returns (/returns) खोलें और file का कोई Order Line ID खोजें, फिर उसका order खोलें। Customer return order को Return Orders में ले जाता है; RTO row RTO दिखाती है, और Cancel Before Dispached return order को Cancelled दिखाता है। Payment का असर Invoice / payment upload के बाद ही आता है।", "watchOut": "Return save हो गया हो लेकिन उसका order न बदला हो, तो संभव है उस account के लिए order कभी upload ही नहीं हुआ — Order Report upload करें, फिर यह returns file दोबारा डालें।" }
        }
      ],
      "checklist": {
        "en": { "report": "Seller_Returns_Report (Myntra Return Layout) — Reports → Operational Reports → REPORT → GENERATE REPORT → DOWNLOAD", "format": ".xlsx, .xls or .csv · max 50 MB · first sheet · row 1 = headers · upload as downloaded (no template to fill)", "dateBasis": "Return created date (blank/1970 or RTO rows fall back to order_rto_date) — record the same From/To in Remarks", "access": "Partner Portal sign-in for the same account (VB 10708 / EJ 45833) + ReconCentral operator account", "destination": "Uploads → Myntra (VB / EJ) → Returns, then Returns (/returns)" },
        "hi": { "report": "Seller_Returns_Report (Myntra Return Layout) — Reports → Operational Reports → REPORT → GENERATE REPORT → DOWNLOAD", "format": ".xlsx, .xls या .csv · अधिकतम 50 MB · पहली sheet · row 1 = headers · जैसी download हो वैसी upload (भरने वाला template नहीं)", "dateBasis": "Return created date (खाली/1970 या RTO rows order_rto_date पर जाती हैं) — वही From/To Remarks में लिखें", "access": "उसी account का Partner Portal sign-in (VB 10708 / EJ 45833) + ReconCentral operator account", "destination": "Uploads → Myntra (VB / EJ) → Returns, फिर Returns (/returns)" }
      },
      "fileChecks": {
        "en": ["Headers on row 1 of the first sheet; seller_id, order_id, order_line_id, type and return_created_date present.", "Every seller_id equals the selected account (10708 VB / 45833 EJ) — one wrong row rejects the whole file.", "One row per Order Line ID; blank/1970 return dates fall back to order_rto_date, rows with neither are skipped with a reason.", "Upload the period's Order Report first: returns update their order's return type and status only within the same account."],
        "hi": ["पहली sheet की row 1 पर headers; seller_id, order_id, order_line_id, type और return_created_date मौजूद।", "हर seller_id चुने गए account के बराबर (10708 VB / 45833 EJ) — एक गलत row पूरी file रोक देती है।", "हर Order Line ID के लिए एक row; खाली/1970 return dates order_rto_date पर जाती हैं, दोनों न हों तो row reason के साथ skip होती है।", "उस period का Order Report पहले upload करें: returns अपने order का return type और status सिर्फ़ उसी account में update करते हैं।"]
      },
      "fieldMap": [
        { "sourceHeader": "seller_id", "targetHeader": "seller_id (account guard)", "required": true, "type": "text", "example": "10708" },
        { "sourceHeader": "order_id", "targetHeader": "order_id (Order Release ID)", "required": true, "type": "text", "example": "100039181524" },
        { "sourceHeader": "order_line_id", "targetHeader": "order_item_id", "required": true, "type": "text", "example": "11093910482" },
        { "sourceHeader": "model", "targetHeader": "fulfilment_type (PPMP = Non-FBM, else FBM)", "required": false, "type": "text", "example": "PPMP" },
        { "sourceHeader": "type", "targetHeader": "return_type (RTO or Customer Return)", "required": true, "type": "text", "example": "Return" },
        { "sourceHeader": "return_created_date", "targetHeader": "return_date (falls back to order_rto_date)", "required": true, "type": "date", "example": "2026-04-24" },
        { "sourceHeader": "order_rto_date", "targetHeader": "fallback return created date", "required": false, "type": "date", "example": "2026-04-25" },
        { "sourceHeader": "return_reason / return_status", "targetHeader": "return_reason / return_status", "required": false, "type": "text", "example": "I did not like the fit / DLS" },
        { "sourceHeader": "seller_sku_code / myntra_sku_code", "targetHeader": "sku / fsn", "required": false, "type": "text", "example": "BT165-Nishi-Peach_XL_SA_Kurtaset" },
        { "sourceHeader": "quantity", "targetHeader": "quantity", "required": false, "type": "integer", "example": "1" },
        { "sourceHeader": "return_tracking_number", "targetHeader": "reverse_logistics_tracking_id", "required": false, "type": "text", "example": "MYSR1208758327" }
      ],
      "fieldMapNote": { "en": "The full row is also kept in myntra_return_details (warehouse, gatepass and tracking fields included) with the raw source row, so no portal column is lost.", "hi": "पूरी row raw source row के साथ myntra_return_details में भी रहती है (warehouse, gatepass और tracking fields सहित), इसलिए कोई portal column नहीं खोता।" },
      "fixtures": {
        "ordersRows": [],
        "returnsRows": [{ "seller_id": "10708", "model": "PPMP", "order_id": "100039181524", "order_line_id": "11093910482", "type": "Return", "status": "Ret Delivered", "return_created_date": "2026-04-24", "order_rto_date": "2026-04-25", "seller_sku_code": "BT165-Nishi-Peach_XL_SA_Kurtaset", "myntra_sku_code": "SNGRKASS113289524", "quantity": "1", "return_reason": "I did not like the fit", "_note": "synthetic sample row from the Myntra Return template (backend/routes/myntraUpload.js)" }],
        "paymentSheets": []
      },
      "remarksExample": { "en": "VB Nov 2026 returns batch — Return Report downloaded from Reports, returns created 1 Nov 2026 to 30 Nov 2026.", "hi": "VB Nov 2026 returns batch — Return Report Reports से download, returns created 1 Nov 2026 से 30 Nov 2026।" },
      "coverageNote": { "en": "Coverage shows the stored return dates across all history for this account, not just this batch. After uploading, the range on Uploads should include your From/To dates.", "hi": "Coverage इस account के पूरे इतिहास की stored return dates दिखाता है, सिर्फ़ यह batch नहीं। Upload के बाद Uploads पर range में आपकी From/To dates आनी चाहिए।" },
      "downstream": { "en": { "page": "Returns", "path": "/returns", "trace": "Search the Order Line ID and open its order to see the updated return type and status." }, "hi": { "page": "Returns", "path": "/returns", "trace": "Order Line ID खोजें और उसका order खोलकर updated return type और status देखें।" } }
    },
    {
      "key": "payment",
      "label": "Payment Data Upload",
      "labelHi": "पेमेंट डेटा अपलोड",
      "dataset": "myntra-invoices",
      "datasetLabel": "Invoice / payment",
      "portalPath": ["Myntra Partner Portal", "Payments → Payments Summary", "Prepaid / Postpaid detailed view + Reports → Payment Reports"],
      "portalPathHi": ["Myntra Partner Portal", "Payments → Payments Summary", "Prepaid / Postpaid detailed view + Reports → Payment Reports"],
      "steps": [
        {
          "step": "Sign in and open Payments → Payments Summary",
          "tool": "Myntra Partner Portal",
          "detail": "Sign in to partnerportal.myntra.com with the account you are paying for (VB Seller ID 10708 or EJ Seller ID 45833) and open Payments → Payments Summary. It splits every amount into Prepaid and Postpaid: Next Payment, Last 3 Payments by payment date, Total Outstanding Payment, and Payments Till Date with its Date Range. Monthly payment documents also sit under Reports → Payment Reports (the Financial Report page).",
          "watchOut": "Prepaid and Postpaid are two halves of the same month's money. Downloading only one leaves the other half's orders looking unpaid.",
          "hi": { "step": "Sign in करके Payments → Payments Summary खोलें", "detail": "partnerportal.myntra.com पर उस account से sign in करें जिसके payment upload करने हैं (VB Seller ID 10708 या EJ Seller ID 45833) और Payments → Payments Summary खोलें। यह हर amount को Prepaid और Postpaid में बाँटता है: Next Payment, payment date के हिसाब से Last 3 Payments, Total Outstanding Payment, और अपनी Date Range के साथ Payments Till Date। Monthly payment documents Reports → Payment Reports (Financial Report page) के नीचे भी मिलते हैं।", "watchOut": "Prepaid और Postpaid एक ही महीने के पैसों के दो हिस्से हैं। सिर्फ़ एक download करने से दूसरे हिस्से के orders unpaid जैसे दिखेंगे।" }
        },
        {
          "step": "Download the Prepaid payment file",
          "tool": "Myntra Partner Portal",
          "detail": "In Payments Summary, click the Prepaid value for the payment date you are uploading — the page says Click on the values for a more detailed view — and download the payment file from that detailed view. Prepaid rows are orders the customer paid for online: their settlement can carry a payment gateway fee column, which Postpaid (cash-on-delivery) rows do not. Keep the file exactly as downloaded.",
          "watchOut": "Note the payment dates inside the file, not just the download date — coverage and reconciliation read the Payment Date column.",
          "hi": { "step": "Prepaid payment file download करें", "detail": "Payments Summary में जिस payment date का upload करना है, उसकी Prepaid value पर click करें — page कहता है Click on the values for a more detailed view — और उस detailed view से payment file download करें। Prepaid rows वे orders हैं जिनके लिए customer ने online payment किया: उनके settlement में payment gateway fee column आ सकती है, जो Postpaid (cash-on-delivery) rows में नहीं होती। File बिल्कुल वैसी रखें जैसी download हो।", "watchOut": "सिर्फ़ download date नहीं, file के अंदर की payment dates नोट करें — coverage और reconciliation Payment Date column पढ़ते हैं।" }
        },
        {
          "step": "Download the Postpaid payment file for the same period",
          "tool": "Myntra Partner Portal",
          "detail": "Download the Postpaid payment file for the same payment date and the same account the same way. Postpaid rows settle after delivery and carry no payment gateway fee. You now hold two files for one period; each is uploaded separately in the steps below.",
          "watchOut": "Do not merge the two files into one sheet. Upload each as downloaded so its rows, dates and NEFT references stay exactly as Myntra issued them.",
          "hi": { "step": "उसी period की Postpaid payment file download करें", "detail": "उसी payment date और उसी account के लिए Postpaid payment file भी उसी तरीके से download करें। Postpaid rows delivery के बाद settle होती हैं और उनमें payment gateway fee नहीं होती। अब आपके पास एक period की दो files हैं; नीचे के steps में हर एक अलग-अलग upload होगी।", "watchOut": "दोनों files को एक sheet में merge न करें। हर file जैसी download हो वैसी upload करें ताकि उसकी rows, dates और NEFT references बिल्कुल वैसे रहें जैसे Myntra ने दिए।" }
        },
        {
          "step": "Know the three row kinds inside each file",
          "tool": "Excel",
          "detail": "Look at the Order Type column without editing: Forward rows are the sale payout for an order line, Reverse rows refund a returned order line (their amounts settle negative), and NOD rows are non-order deductions (brand, marketing, storage and similar charges) with no order line. All three upload together; NOD rows are reported separately and never join an order.",
          "watchOut": "A Reverse row is not an error or a duplicate of its Forward row. Deleting it removes the return's money from reconciliation.",
          "hi": { "step": "हर file के अंदर तीन तरह की rows समझें", "detail": "Order Type column edit किए बिना देखें: Forward rows किसी order line का sale payout हैं, Reverse rows returned order line का refund हैं (उनकी amounts negative settle होती हैं), और NOD rows non-order deductions हैं (brand, marketing, storage जैसे charges) जिनका कोई order line नहीं होता। तीनों साथ upload होती हैं; NOD rows अलग report होती हैं और कभी किसी order से नहीं जुड़तीं।", "watchOut": "Reverse row कोई error या उसकी Forward row की duplicate नहीं है। उसे हटाने से reconciliation से return के पैसे मिट जाएँगे।" }
        },
        {
          "step": "Check Seller IDs and leave dates and IDs untouched",
          "tool": "Excel",
          "detail": "Check every Seller ID equals the selected account (10708 VB / 45833 EJ) — the payment importer applies the same whole-file guard as orders and returns. Leave everything else untouched: payment dates are written M/D/YY (4/2/26 means 2 April 2026) and are read month-first on purpose, long IDs may start with an apostrophe that the importer strips, and fees are reported GST-inclusive and split automatically.",
          "watchOut": "Never reformat dates, strip apostrophes by hand or re-save the file from Excel: day and month swap, and 18-digit IDs round into different numbers.",
          "hi": { "step": "Seller IDs जाँचें और dates व IDs को हाथ न लगाएँ", "detail": "जाँचें कि हर Seller ID चुने गए account के बराबर है (10708 VB / 45833 EJ) — payment importer भी orders और returns जैसा ही पूरी-file वाला guard लगाता है। बाकी सब वैसा छोड़ें: payment dates M/D/YY में लिखी होती हैं (4/2/26 का मतलब 2 April 2026) और जानबूझकर month-first पढ़ी जाती हैं, लंबे IDs के आगे apostrophe हो सकती है जिसे importer हटाता है, और fees GST-inclusive report होती हैं और अपने आप split होती हैं।", "watchOut": "Dates कभी reformat न करें, apostrophes हाथ से न हटाएँ और file Excel से दोबारा save न करें: day और month आपस में बदल जाएँगे, और 18-digit IDs rounded होकर अलग numbers बन जाएँगे।" }
        },
        {
          "step": "Go to ReconCentral → Uploads and select the same account",
          "tool": "ReconCentral",
          "detail": "Open Data & Setup → Uploads and under Select dataset type click the file's account: Myntra (VB) for Seller ID 10708 or Myntra (EJ) for Seller ID 45833. Every payment row is stored under this account, and Payment Check reads the same account split.",
          "watchOut": "The wrong account rejects the whole payment file with the Seller ID message and saves nothing — for Prepaid and Postpaid files alike.",
          "hi": { "step": "ReconCentral → Uploads जाकर वही account चुनें", "detail": "Data & Setup → Uploads खोलें और Select dataset type के नीचे file का account चुनें: Seller ID 10708 के लिए Myntra (VB) या Seller ID 45833 के लिए Myntra (EJ)। हर payment row इसी account के नीचे save होती है, और Payment Check भी यही account split पढ़ता है।", "watchOut": "गलत account पूरी payment file को Seller ID message के साथ रोक देगा और कुछ save नहीं होगा — Prepaid और Postpaid दोनों files के लिए।" }
        },
        {
          "step": "Select Invoice / payment",
          "tool": "ReconCentral",
          "detail": "Choose the Invoice / payment dataset. Its note on the Uploads page says this is the only place Myntra payment files are uploaded, and that Payment Check → Myntra reads them. Download template (with 2–3 sample rows) only shows the generic invoice columns for comparison; the real Prepaid/Postpaid exports upload as downloaded, fee columns included.",
          "watchOut": "Do not use Sales / orders or Returns for a payment file, and do not upload payment files anywhere except this dataset.",
          "hi": { "step": "Invoice / payment चुनें", "detail": "Invoice / payment dataset चुनें। Uploads page पर इसके note में लिखा है कि Myntra payment files सिर्फ़ यहीं upload होती हैं, और Payment Check → Myntra इन्हें पढ़ता है। Download template (with 2–3 sample rows) सिर्फ़ मिलान के लिए generic invoice columns दिखाता है; असली Prepaid/Postpaid exports जैसी download हों वैसी upload होती हैं, fee columns सहित।", "watchOut": "Payment file के लिए Sales / orders या Returns का उपयोग न करें, और payment files इस dataset के अलावा कहीं upload न करें।" }
        },
        {
          "step": "Upload the Prepaid file first",
          "tool": "ReconCentral",
          "detail": "Drop the Prepaid file on Drag & drop your file here. The upload starts on its own and reports saved and skipped rows. The payment reference (NEFT ID / UTR) on each row is how Payment Check groups the money, so a file without payment references needs checking at the portal before it can reconcile.",
          "watchOut": "Wait for this file's result before dropping the next one. Dropping both at once hides which file a skipped row came from.",
          "hi": { "step": "पहले Prepaid file upload करें", "detail": "Prepaid file को Drag & drop your file here पर डालें। Upload अपने आप शुरू होता है और saved व skipped rows report करता है। हर row का payment reference (NEFT ID / UTR) ही वह है जिससे Payment Check पैसों को group करता है, इसलिए बिना payment references वाली file reconcile होने से पहले portal पर जाँचनी होगी।", "watchOut": "अगली file डालने से पहले इस file के result का इंतज़ार करें। दोनों एक साथ डालने से पता नहीं चलेगा कि skipped row किस file से आई।" }
        },
        {
          "step": "Upload the Postpaid file second",
          "tool": "ReconCentral",
          "detail": "With the same account and the same Invoice / payment dataset still selected, drop the Postpaid file and wait for its own result. Both files land in the same payment store under this account, told apart by their payment references and dates — neither overwrites the other.",
          "watchOut": "Re-check the account before this drop. Switching accounts between the two files splits one month's money across VB and EJ.",
          "hi": { "step": "फिर Postpaid file upload करें", "detail": "वही account और वही Invoice / payment dataset चुना रहने दें, Postpaid file डालें और उसके अपने result का इंतज़ार करें। दोनों files इस account के नीचे एक ही payment store में जाती हैं, अपने payment references और dates से अलग पहचानी जाती हैं — कोई दूसरी को overwrite नहीं करती।", "watchOut": "इस drop से पहले account दोबारा जाँचें। दोनों files के बीच account बदलने से एक महीने के पैसे VB और EJ में बँट जाएँगे।" }
        },
        {
          "step": "Read skipped rows and status mismatches",
          "tool": "ReconCentral",
          "detail": "Read every skip reason: a missing invoice identity or date, an invalid amount or quantity, or a payment status that does not match Amount Received against Net Payable (status is Paid, Partial or Pending from those two amounts). Correct the source or re-download the file, then upload that file again; the same settlement row updates in place instead of duplicating.",
          "watchOut": "Do not hand-edit amounts to force a status. If Amount Received truly differs from Net Payable, Partial or Pending is the correct answer, not a mistake.",
          "hi": { "step": "Skipped rows और status mismatches पढ़ें", "detail": "हर skip reason पढ़ें: invoice identity या date न होना, invalid amount या quantity, या ऐसा payment status जो Net Payable के सामने Amount Received से match न करे (status इन्हीं दो amounts से Paid, Partial या Pending बनता है)। Source ठीक करें या file दोबारा download करें, फिर वही file दोबारा upload करें; वही settlement row duplicate होने की जगह वहीं update होती है।", "watchOut": "Status ज़बरदस्ती लाने के लिए amounts हाथ से न बदलें। Amount Received सच में Net Payable से अलग हो तो Partial या Pending ही सही जवाब है, गलती नहीं।" }
        },
        {
          "step": "Mention file kind, month and payment dates in Remarks — once per file",
          "tool": "ReconCentral",
          "detail": "After each file, write its remark (Add a remark for this upload (optional)) and Save, naming the account, the file kind and the payment period, for example: VB Nov 2026 Prepaid payment batch — Payment Date 1 Nov 2026 to 30 Nov 2026. Then repeat for the Postpaid file. History keeps Prepaid and Postpaid as separate upload entries.",
          "watchOut": "One shared remark for both files hides which half of the month is missing when only one upload fails.",
          "hi": { "step": "Remarks में file kind, महीना और payment dates लिखें — हर file के लिए अलग", "detail": "हर file के बाद उसका remark (Add a remark for this upload (optional)) लिखकर Save करें — account, file kind और payment period के साथ, उदाहरण: VB Nov 2026 Prepaid payment batch — Payment Date 1 Nov 2026 से 30 Nov 2026। फिर Postpaid file के लिए यही दोहराएँ। History में Prepaid और Postpaid अलग-अलग upload entries रहती हैं।", "watchOut": "दोनों files के लिए एक साझा remark होने से पता नहीं चलेगा कि महीने का कौन-सा हिस्सा missing है जब सिर्फ़ एक upload fail हो।" }
        },
        {
          "step": "Verify in Payment Check → Myntra",
          "tool": "ReconCentral",
          "detail": "Open Payment Check (/payments) for this Myntra account and check the month: Forward sale amounts, Reverse return refunds, fees and the bank received should now move together, grouped by payment reference (NEFT cycle), while NOD deductions stay listed separately from order money. Orders settle only when their Order Line ID matches a payment row of the same account.",
          "watchOut": "Orders still unsettled usually means the Orders upload is missing for that period, the other payment file (Prepaid or Postpaid) was skipped, or the payment went to the other account. Check upload history per account before re-uploading.",
          "hi": { "step": "Payment Check → Myntra में जाँचें", "detail": "इस Myntra account के लिए Payment Check (/payments) खोलें और महीना जाँचें: Forward sale amounts, Reverse return refunds, fees और bank received अब साथ-साथ चलने चाहिए, payment reference (NEFT cycle) से grouped, जबकि NOD deductions order के पैसों से अलग listed रहती हैं। Orders तभी settle होते हैं जब उनका Order Line ID उसी account की payment row से match करे।", "watchOut": "Orders अब भी unsettled हों तो आम तौर पर मतलब है उस period का Orders upload missing है, दूसरी payment file (Prepaid या Postpaid) छूट गई, या payment दूसरे account में गया। दोबारा upload से पहले हर account की upload history जाँचें।" }
        }
      ],
      "checklist": {
        "en": { "report": "Prepaid payment file + Postpaid payment file (same account, same period) — payment reports", "format": ".xlsx, .xls or .csv · max 50 MB · first sheet · row 1 = headers · upload each file exactly as downloaded; never merge or re-save them", "dateBasis": "Payment Date inside the file (written M/D/YY, read month-first) — record each file's period in its own Remarks entry", "access": "Partner Portal sign-in for the same account (VB 10708 / EJ 45833) + ReconCentral operator account", "destination": "Uploads → Myntra (VB / EJ) → Invoice / payment, then Payment Check (/payments)" },
        "hi": { "report": "Prepaid payment file + Postpaid payment file (वही account, वही period) — payment reports", "format": ".xlsx, .xls या .csv · अधिकतम 50 MB · पहली sheet · row 1 = headers · हर file बिल्कुल वैसी upload करें जैसी download हो; कभी merge या दोबारा save न करें", "dateBasis": "File के अंदर की Payment Date (M/D/YY में लिखी, month-first पढ़ी जाती है) — हर file का period उसकी अपनी Remarks entry में लिखें", "access": "उसी account का Partner Portal sign-in (VB 10708 / EJ 45833) + ReconCentral operator account", "destination": "Uploads → Myntra (VB / EJ) → Invoice / payment, फिर Payment Check (/payments)" }
      },
      "fileChecks": {
        "en": ["Download both files for the period: Prepaid and Postpaid. One without the other leaves half the month unpaid.", "Every Seller ID equals the selected account (10708 VB / 45833 EJ) in both files — one wrong row rejects that whole file.", "Upload files exactly as downloaded: M/D/YY dates and apostrophe-led IDs are handled by the importer; Excel re-saves corrupt both.", "Each settlement row is unique by invoice, date, SKU, payment reference, order type and order line — re-uploading a corrected file updates it, never duplicates it."],
        "hi": ["Period की दोनों files download करें: Prepaid और Postpaid। एक बिना दूसरी के महीने का आधा हिस्सा unpaid रहेगा।", "दोनों files में हर Seller ID चुने गए account के बराबर (10708 VB / 45833 EJ) — एक गलत row उस पूरी file को रोक देती है।", "Files बिल्कुल वैसी upload करें जैसी download हों: M/D/YY dates और apostrophe वाले IDs importer संभालता है; Excel की दोबारा save दोनों बिगाड़ देती है।", "हर settlement row invoice, date, SKU, payment reference, order type और order line से unique है — ठीक की गई file दोबारा upload करने से वह update होती है, duplicate कभी नहीं।"]
      },
      "fieldMap": [
        { "sourceHeader": "Seller ID", "targetHeader": "seller_id (account guard)", "required": true, "type": "text", "example": "10708" },
        { "sourceHeader": "Invoice Number (or Order Release ID)", "targetHeader": "invoice_number", "required": true, "type": "text", "example": "100019530457" },
        { "sourceHeader": "Invoice / Payment Date (M/D/YY)", "targetHeader": "invoice_date / payment_date", "required": true, "type": "date", "example": "4/2/26 → 2026-04-02" },
        { "sourceHeader": "Order Release ID", "targetHeader": "order_release_id", "required": false, "type": "text", "example": "100019530457" },
        { "sourceHeader": "Order Line ID", "targetHeader": "order_line_id (joins orders)", "required": false, "type": "text", "example": "11074259318" },
        { "sourceHeader": "Order Type", "targetHeader": "order_type (forward / reverse / nod)", "required": false, "type": "text", "example": "Forward" },
        { "sourceHeader": "Customer Paid Amt", "targetHeader": "invoice_amount", "required": true, "type": "decimal", "example": "1435.24" },
        { "sourceHeader": "Commission", "targetHeader": "commission_amount (stored ex-GST; GST split out)", "required": false, "type": "decimal", "example": "283.92 incl GST" },
        { "sourceHeader": "Logistics Commission (Fixed + Shipping + Pick & Pack + Gateway)", "targetHeader": "fixed_fee / shipping_fee / pick_pack_fee / gateway_fee amounts", "required": false, "type": "decimal", "example": "53.10 incl GST" },
        { "sourceHeader": "IGST + CGST + SGST TCS", "targetHeader": "tcs_amount", "required": false, "type": "decimal", "example": "14.35" },
        { "sourceHeader": "TDS", "targetHeader": "tds_amount", "required": false, "type": "decimal", "example": "12.10" },
        { "sourceHeader": "Net Payable", "targetHeader": "net_payable", "required": false, "type": "decimal", "example": "1095.00" },
        { "sourceHeader": "Amount Received / Settled Amount", "targetHeader": "amount_received (status Paid / Partial / Pending)", "required": false, "type": "decimal", "example": "1095.00" },
        { "sourceHeader": "NEFT Ref / Payment Reference", "targetHeader": "payment_reference (NEFT cycle)", "required": false, "type": "text", "example": "NEFT123" }
      ],
      "fieldMapNote": { "en": "The generic template (Invoice Number, Invoice Date, SKU, Quantity, MRP, Selling Price, Commission %, TDS %, Net Payable, Amount Received, Payment Reference, Status) also uploads. Real Myntra exports use the fee layout above: fees arrive GST-inclusive and are stored GST-free (commission ÷ 1.18) so fee checks compare like with like. Prepaid rows can carry a payment gateway fee; Postpaid rows do not.", "hi": "Generic template (Invoice Number, Invoice Date, SKU, Quantity, MRP, Selling Price, Commission %, TDS %, Net Payable, Amount Received, Payment Reference, Status) भी upload होता है। असली Myntra exports ऊपर वाला fee layout उपयोग करते हैं: fees GST-inclusive आती हैं और GST-free store होती हैं (commission ÷ 1.18) ताकि fee checks ठीक से compare हों। Prepaid rows में payment gateway fee आ सकती है; Postpaid rows में नहीं।" },
      "fixtures": {
        "ordersRows": [],
        "returnsRows": [],
        "paymentSheets": [{ "sheet": "Invoice Upload (template)", "sheetKey": "invoice", "targetTable": "mp_invoices", "row": { "Invoice Number": "INV-2026-001", "Invoice Date": "2026-03-15", "SKU": "SKU123", "Quantity": "1", "Invoice Amount": "799", "Commission Amount": "95.88", "TDS Amount": "7.99", "Net Payable": "696.13", "Amount Received": "696.13", "Payment Date": "2026-04-05", "Payment Reference": "NEFT123", "Status": "Paid", "_note": "verbatim template sample (backend/routes/mpSettlement.js); real Prepaid/Postpaid exports carry the fee columns in the field map instead" } }]
      },
      "remarksExample": { "en": "VB Nov 2026 Prepaid payment batch — Payment Date 1 Nov 2026 to 30 Nov 2026 (Postpaid file uploaded separately).", "hi": "VB Nov 2026 Prepaid payment batch — Payment Date 1 Nov 2026 से 30 Nov 2026 (Postpaid file अलग upload हुई)।" },
      "coverageNote": { "en": "Coverage shows the stored Payment Dates across all history for this account, not just this batch. After both uploads, the range on Uploads should include both files' payment dates.", "hi": "Coverage इस account के पूरे इतिहास की stored Payment Dates दिखाता है, सिर्फ़ यह batch नहीं। दोनों uploads के बाद Uploads पर range में दोनों files की payment dates आनी चाहिए।" },
      "downstream": { "en": { "page": "Payment Check", "path": "/payments", "trace": "Pick the Myntra account and month: Forward, Reverse and NOD money appears by NEFT payment reference, and settled orders link by Order Line ID." }, "hi": { "page": "Payment Check", "path": "/payments", "trace": "Myntra account और महीना चुनें: Forward, Reverse और NOD पैसे NEFT payment reference से दिखते हैं, और settled orders Order Line ID से जुड़ते हैं।" } }
    }
  ],
  "lastUpdated": "31 Dec 2026"
};

