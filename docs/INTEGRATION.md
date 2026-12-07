# قراردادها و یکپارچه‌سازی

وضعیت: receiver خصوصی Development/Testing و producerهای outbox برای ثبت‌نام Ready در Identity و چرخهٔ دعوت Business پیاده شده‌اند. harness سه‌مالکی اکنون هر سه API و PostgreSQL مستقل را در یک اجرای واقعی آزمایش می‌کند؛ اتصال BFF مرورگر و انتشار عمومی فعال نشده‌اند.

## قراردادهای ورودی Referral

`contracts/referral-attribution-v1.schema.json` برای رخدادهای داخلی قبلی باقی است. `contracts/referral-attribution-v2.schema.json` قرارداد ارسال Identity/Business است؛ فیلد `invitationPurpose` در رخدادهای دعوت Business یکی از `CUSTOMER`/`STAFF` است و برای رخدادهای غیر دعوت `null` می‌ماند.

مسیر خصوصی `POST /internal/v1/referral-events` در `src/http/growthEventHost.js` فقط در Development/Testing اجرا و فقط روی IPv4 loopback bind می‌شود. کلاینت‌ها باید JSON خام دقیق را با HMAC-SHA256 امضا کنند. canonical string به‌ترتیب شامل method، path، source ID، timestamp میلی‌ثانیه‌ای، nonce و SHA-256 بایت‌های body است؛ کلید ۳۲ بایتی base64url برای Identity و Business جداست. skew حداکثر ۳۰ ثانیه و body حداکثر ۶۴ KiB است. شناسهٔ source از کلید تنظیم‌شده resolve می‌شود؛ `sourceSystem` داخل payload باید با همان هویت بخواند.

Growth پس از اعتبارسنجی امضا، `targetPlatformId` را با platform scope همان کلید تطبیق می‌دهد. برای Business، `businessId` فقط از `targetBusinessId` امضاشده (یا `subjectId` در رخداد ثبت Business) استخراج و با مجوز داخلی Growth تطبیق می‌شود؛ header/body بدون امضا هویت یا scope نیستند. nonce برای انتقال امن تولید می‌شود و replay اثر تکراری ندارد، چون `(sourceSystem, sourceEventId)` و digest در تراکنش Growth یکتا هستند. یک event id با payload متفاوت conflict ثابت می‌دهد.

پذیرش منبع در کد به‌طور مشخص:

- Identity فقط evidence ثبت‌نام/پذیرش Person در context پلتفرم را می‌تواند گزارش کند.
- Business فقط eventهای scope همان `businessId` و `platformId` را ثبت می‌کند؛ ایجاد/پذیرش عضویت همچنان متعلق به Business است.
- Growth Referral فقط دعوت پلتفرمی را مدیریت می‌کند؛ تأیید منبع، purpose و مخاطب باید در خود سیستم مالک انجام شود.
- Growth Steward و Legacy Importer به actor و permission صریح نیاز دارند.

## انتشار و تحویل

- Identity در همان تراکنش Ready که `PersonRegistered` را به `event_outbox` می‌نویسد، یک ردیف در `identity_growth_attribution_outbox` می‌سازد. payload فقط Person ID، platform scope، زمان Ready و مرجع رخداد دارد؛ contact، نام، Organization و Credential منتشر نمی‌شوند. تحویل worker قابل opt-in و مستقل است و روی خطای transport با backoff ادامه می‌یابد.
- Business در تراکنش محلی ایجاد، revoke و `consumeAndApply` دعوت، ردیف `business.growth_event_outbox` می‌سازد. acceptance، تغییر invitation و ایجاد/یافتن همان رابطهٔ CUSTOMER یا STAFF در همان transaction باقی می‌مانند. payload توکن، contact، contact commitment، proof یا credential ندارد. purpose و وضعیت واقعی رابطه همراه شواهد محلی ثبت می‌شوند.
- Business worker ابتدا رخدادهای دعوت را به ترتیب همان invitation تحویل می‌دهد؛ رخداد بعدی تا تأیید قبلی claim نمی‌شود. در صورت دریافت acceptance زودتر از creation، Growth با `503 SOURCE_EVENT_NOT_READY` پاسخ می‌دهد تا ارسال‌کننده retry کند. پس از ثبت creation، retry همان source event id ایمن است.
- رخدادهای 5xx، 408، 425 و 429 دوباره زمان‌بندی می‌شوند؛ خطاهای دائمی به `recovery_needed` می‌روند و با SQL عملیاتی محدود به همان ردیف outbox قابل بررسی/بازپخش‌اند. متن خطا/بدنهٔ درخواست در log ذخیره نمی‌شود.
- outbox منبع و repository خصوصی ریپوی دیگر خوانده نمی‌شود. هیچ تراکنش توزیع‌شده‌ای ادعا نشده؛ ممکن است Growth موقتاً از منبع عقب بماند، ولی retry و deduplication اثر تکراری را مهار می‌کنند.

اتصال فقط وقتی فعال است که کلیدها، platform ID، origin خصوصی و flag صریح هر owner service تنظیم شوند. Identity و Business هنوز gateهای Development/Testing خود را دارند؛ این کد مجوز انتشار Identity یا فعال‌سازی endpoint عمومی نیست.

در Business، endpointهای خصوصی و feature-gated برای صدور و پذیرش دعوت موجودند. مسیر پذیرش از BFF و صفحه‌های پذیرش دو محصول پیاده شده، اما runtime دوفرانت آن با PostgreSQL/Chromium در این برش دوباره آزموده نشده است؛ صدور هنوز از BFF و UI متصل نیست. در مخزن Communication قرارداد/مستندات وجود دارد، اما provider و adapter اجرایی برای تحویل دعوت پیدا نشد؛ بنابراین صدور دعوت یا ساخت لینک، پیام تحویل‌شده محسوب نمی‌شود.

برش G13 در Business اکنون عملیات خصوصی تأیید مشتری دارد: فقط همان معرف ثابت دعوت که هنوز مالک فعال همان Business است می‌تواند `PendingApproval` را به `Active` ببرد. migration `006_customer_introducer_approval.sql` منبع دعوت/معرف و زمان/actor تأیید را حفظ می‌کند، audit غیرقابل‌تغییر می‌نویسد و `INTRODUCER_APPROVED` را در همان تراکنش در outbox ثبت می‌کند. مسیر BFF نیز با session موجود، CSRF و origin guard پیاده و به‌صورت پیش‌فرض خاموش است. آزمون Business با PostgreSQL این عملیات، retry هم‌زمان، self/cross-business/staff/suspended-introducer ردشده، audit و payload outbox را بررسی کرد؛ مقصد HTTP آن آزمون برای تحویل Growth همچنان in-memory بود.

G13 کامل نیست: در کد فعال Business/BusinessCapability مسیر عملیاتی سفارش/معامله‌ای برای افزودن gate پیدا نشد و این برش grant ساختگی یا endpoint جایگزین ایجاد نکرد. اطلاع‌رسانی نمایش‌نام/تماس معرف و وابستگی I02 نیز باز است. Growth مجوز معامله صادر نمی‌کند و این سیاست آراز به STAFF فقیه‌یار اعمال نمی‌شود.

## جهت وابستگی

Growth از قراردادهای عمومی دامنه‌های مالک استفاده می‌کند. دسترسی مستقیم به جداول Identity، Business، Finance یا IoT و نوشتن دوگانه در آنها مجاز نیست. رخدادهای منبع با adapter به زبان داخلی Growth تبدیل می‌شوند؛ نام‌های زیر الزاماً نام رخداد موجود در ریپوهای دیگر نیستند.

| ورودی از مالک | اثر مورد انتظار |
| --- | --- |
| ثبت‌نام معتبر Person از Identity | اتصال دعوت تأییدشده به فرد، تثبیت انتساب جذب یا ثبت حالت مستقیم |
| پذیرش دعوت/ایجاد رابطه از Business و اثبات گیرنده از Identity | ثبت معرفی به همان Business، بدون ایجاد مجدد عضویت |
| تأیید معرف در Business | تکمیل شواهد و بررسی شرط برنامه؛ بدون اعطای مجوز توسط Growth |
| ایجاد Business و شواهد معرفی آن | انتساب جذب خود کسب‌وکار |
| خرید قطعی/خدمت تکمیل‌شده از مالک عملیات | بررسی شرایط conversion و پاداش |
| لغو/استرداد از مالک عملیات | برگشت متناسب امتیاز، پاداش یا سهم استفاده طبق سیاست |
| نتیجهٔ پرداخت/تخصیص اعتبار از Finance | تکمیل وضعیت پرداخت پاداش؛ تحویل درخواست، پرداخت موفق محسوب نمی‌شود |

## رابط‌های مورد انتظار

| بخش | دستور/پرس‌وجوی پیشنهادی |
| --- | --- |
| Referral | IssueReferralCode، RegisterInvitationEvidence، AcceptVerifiedReferral، RecordDirectAcquisition، CorrectAttribution، GetPlatformAttribution، GetBusinessAttribution، GetAttributionHistory |
| Loyalty | DefineProgram، EvaluateQualification، GrantPoints، ReservePoints، CommitPointsRedemption، ReleasePoints، ReverseGrant، GetBalance، GetLedger |
| Promotions | DefinePromotion، EvaluateOffer، ReserveRedemption، CommitRedemption، ReleaseRedemption، ReverseRedemption |

خروجی‌های پیشنهادی: ReferralAttributionRecorded، ReferralAttributionCorrected، RewardQualified، PointsGranted، PointsRedeemed، RewardReversed، PromotionRedemptionCommitted و RewardPaymentRequested.

هر قرارداد منتشرشده نسخهٔ schema، شناسهٔ پایدار، محدوده، خطاهای قابل تشخیص و سیاست سازگاری دارد. قراردادهای عمومی هر بخش مستقل نسخه‌بندی می‌شوند. رخداد عمومی نباید اطلاعات تماس یا جزئیات خصوصی بررسی تقلب را منتشر کند.

## قابلیت اعتماد و اجرای هم‌زمان

- ورودی معتبر شامل sourceSystem، eventId، نوع و نسخه، شناسهٔ موضوع، محدوده، occurredAt و evidence مستقل است. recordedAt را Growth ثبت می‌کند؛ `occurredAt: null` برای تاریخ واقعاً نامعلوم پذیرفته می‌شود.
- ورودی‌ها احراز منبع و مجوز می‌شوند؛ کلاینت نمی‌تواند با ادعای ثبت‌نام، خرید یا تأیید معرف پاداش بسازد.
- تحویل تکراری انتظار می‌رود. source event ID و digest در همان تراکنش با invitation/attribution ثبت می‌شوند؛ یک ID با payload متفاوت conflict است. این outbox سرویس منبع یا تراکنش توزیع‌شده ایجاد نمی‌کند.
- علاوه بر eventId، کلید یکتای کسب‌وکاری برای conversion و نسخهٔ برنامه لازم است تا دو شناسهٔ رخداد برای یک خرید، دو پاداش نسازند.
- سقف کوپن، بودجه و ماندهٔ امتیاز زیر رقابت هم‌زمان نیز باید حفظ شود؛ ارزیابی خواندنی سهمیه مصرف نمی‌کند.
- رزرو، commit و release با شناسهٔ رزرو و کلید idempotency انجام می‌شوند. انقضا با نهایی‌سازی هم‌زمان سازگار است؛ commit دیررس نباید سهمیهٔ آزادشده را مصرف قطعی فرض کند.
- رخداد دیررس یا خارج از ترتیب با retry منبع بازیابی می‌شود؛ source invitation باید پیش از پذیرش در Growth ثبت شده باشد. بازیابی دستی رخداد terminal در outbox مستند است، اما reconciliation دوره‌ای بین مخازن هنوز پیاده نشده است.
- تراکنش توزیع‌شده مفروض نیست. خطاهای Finance/Communication با retry کنترل‌شده، reconciliation و وضعیت قابل پیگیری مدیریت می‌شوند؛ ثبت انتساب به موفقیت ارسال پیام وابسته نیست.
- شناسهٔ رهگیری، مرجع منبع و نسخهٔ سیاست برای حسابرسی نگهداری می‌شوند. payload حساس در لاگ عمومی درج نمی‌شود.

## مهاجرت منابع موجود

1. ServiceBusiness مرجع legacy است. تعریف Referral در `PLATFORM_MODULE_MAP.md` و منابع مرتبط بررسی و فقط بخش سازگار با معماری ترکیبی فعلی استفاده شود؛ وابستگی به ریپوی خدماتی بازسازی نشود.
2. در IoT، `smart-core/backend/prisma/schema.prisma` دارای referralCode و referredById است و `src/modules/auth/auth.service.ts` آنها را در ثبت‌نام استفاده می‌کند. وجود کد، سلامت داده یا آمادگی مهاجرت را اثبات نمی‌کند.
3. پیش از انتقال: فهرست کدها و روابط، ارجاع به Person، کد تکراری، معرف حذف‌شده، چرخه‌ها، معرفی خود و تاریخ‌های موجود بررسی شوند. هویت‌های IoT باید با شناسهٔ مرجع Identity نگاشت صریح داشته باشند؛ یکسان بودن UUID فرض نمی‌شود.
4. دادهٔ قدیمی با sourceSystem، legacyId و کیفیت شواهد وارد شود. ثبت دوبارهٔ migration بی‌اثر باشد؛ زمان یا کسب‌وکار نامعلوم جعل نشود. پاداش معوقهٔ خودکار از روی دادهٔ legacy صادر نشود.
5. داده و کد معرف فعلی Business/Identity، از جمله introducer_person_id و immutable inviter، تا تدوین قرارداد و تطبیق با Growth حفظ می‌شوند. مرجع مجوز معامله همچنان مالک فعلی است.
6. cutover باید یک نویسندهٔ مرجع برای انتساب مشخص کند؛ کدهای صادرشده تا پایان اعتبار قابل resolve بمانند. شمارش و نمونه‌های رکورد قبل/بعد تطبیق داده شوند و برنامهٔ بازگشت بدون صدور دوبارهٔ پاداش تهیه شود.
7. سند معماری Platform و راهنمای ریپوهای مصرف‌کننده در زمان اجرای مهاجرت به این مالکیت ارجاع داده شوند. انتشار این اسناد به‌تنهایی cutover نیست.

## Fresh two-owner delivery verification — 2026-12-03

From the sibling SmartCoreBusiness checkout, set `SMARTCORE_POSTGRES_BIN` to a
PostgreSQL bin directory and run `npm run test:growth:postgres`. The runner creates
and stops its own disposable loopback-only cluster and uses separate
`smartcore_business_test` and `smartcore_growth_test` databases. Versioned
migrations run as restricted migrators; delivery and Growth queries run as
restricted runtime logins with forced RLS.

The two PostgreSQL integration tests passed: independent Growth persistence and
Business outbox → signed HTTP → Growth PostgreSQL. Coverage includes two different
business introducers for one Person, atomic approval delivery, retryable rejection
of acceptance arriving before creation, failure before commit, lost response after
commit, duplicate acknowledgement, persisted backoff, tenant scope rejection and
unchanged pre-existing platform attribution/evidence. Platform referral evidence
is seeded as a fixture through Growth's service; no real Identity referral
issuance/acceptance or three-owner/browser acceptance is claimed. G10–G14 remain
open for their remaining requirements. The Identity timing issue documented
elsewhere remains historically unexplained and must not be inferred from this
two-owner test.

## Fresh three-owner referral and invitation verification — 2026-12-03

Reproduce from `repos/SmartCoreBusiness` with PostgreSQL 18 and the workspace-local
.NET SDK:

```powershell
$env:SMARTCORE_POSTGRES_BIN = 'D:\Program Files\PostgreSQL\18\bin'
$env:SMARTCORE_DOTNET = 'E:\miranco.project\SmartCorePlatform\.dotnet\dotnet.exe'
npm run test:growth
```

The runner created an isolated PostgreSQL cluster and separate Identity,
Business and Growth databases; it built the Identity API, ran the official
migrations, started the owner APIs on loopback and used restricted runtime
roles. The fresh result was **3/3 tests passed**. The new three-owner flow
issued/resolved/revoked platform referrals through signed Growth HTTP, then
registered and verified a person through the actual Identity HTTP API. The
Identity Ready/outbox worker delivered to the real Growth HTTP receiver and
PostgreSQL repository; a response was intentionally lost after Growth commit,
and Identity retried without duplicate attribution. Timestamps and original
platform referrer were checked, and Growth PostgreSQL persistence survived a
receiver restart.

The same Person then received and accepted CUSTOMER invitations through the
Business HTTP API for two independently scoped businesses and two distinct
introducers. One invitation was accepted concurrently twice; exactly one
response reported a fresh acceptance and the other an idempotent retry.
Business relationships remained `PendingApproval`; Growth retained separate
business histories and the platform referrer remained unchanged. This test
does not run platform-referral issuance through the browser BFF, exercise every
expired/revoked/invalid token through Identity registration, restart the source
worker after each failure mode, test competing platform referrals, or enforce
the operational trade/transaction permission gate. It is not G10/G11 phase
acceptance, Chromium evidence, real message delivery, or release approval.

## Fresh Araz BFF/Chromium referral verification — 2026-12-03

The earlier browser limitation above was narrowed by a separate, fresh P01 B2
run using a dedicated local-data root, PostgreSQL port 55441, loopback HTTPS
origins and a separate Growth PostgreSQL test database. Reproduce from the
workspace root:

```powershell
$env:LOCALAPPDATA = Join-Path $env:TEMP 'copilot-growth-g10-20261203'
$env:P01_POSTGRES_PORT = '55441'
$env:P01_POSTGRES_BIN = 'D:\Program Files\PostgreSQL\18\bin'
$env:SMARTCORE_E2E_PORT_OFFSET = '21000'
$env:SMARTCORE_DOTNET = 'E:\miranco.project\SmartCorePlatform\.dotnet\dotnet.exe'
$env:P01_GROWTH_REFERRAL_E2E = 'yes'
node .\repos\SmartCorePlatform\tools\p01\p01.mjs db-init
node .\repos\SmartCorePlatform\tools\p01\p01.mjs test-bff-growth-referral
node .\repos\SmartCorePlatform\tools\p01\p01.mjs db-stop
```

The fresh run built Identity API, BFF, Identity tests and the browser app, then
passed B2 HTTP and real Chromium checks. On Araz's HTTPS origin Chromium used
the authenticated BFF session to issue, resolve and revoke referrals; completed
a referred registration through OTP, Ready and Identity's outbox worker; and
verified the attribution in the separate Growth PostgreSQL repository. A
direct registration had no platform attribution. Malformed and revoked tokens
did not block registration/Ready and created no attribution. With the Growth
receiver stopped after Identity committed the registration/outbox, retry
recovered delivery after receiver restart without duplicate attribution.
Browser checks also verified that tokens were absent from the URL and browser
storage and that the page had no JavaScript errors.

This run used only isolated test databases and Identity's protected Development
OTP inbox; it did not send SMS/email or deliver a Communication message.
Development service processes/data were preserved, and only the P01-managed
cluster on port 55441 was stopped after the run. It does not cover expiry or
competing platform referrals end-to-end, replace the three-owner Business
invitation harness, exercise a sender restart for every failure window, or
verify an operational transaction gate. G10/G11 and G12–G14 remain open.
