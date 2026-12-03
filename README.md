# SmartCoreGrowth

زیرسامانهٔ مشترک جذب، معرفی، وفاداری و پیشنهادهای تشویقی در اکوسیستم SmartCore.

**وضعیت:** برش داخلی اولیه و کد integration خصوصی Identity/Business پیاده شده است. آزمون end-to-end با PostgreSQLهای هر سه مالک در این نوبت اجرا نشد؛ اتصال عملیاتی/انتشار عمومی PASS اعلام نمی‌شود.

**نسخهٔ مستندات:** 0.1.0 — 2026-12-02

SmartCoreGrowth ثبت می‌کند چه کسی، توسط چه شخص یا کسب‌وکاری، در چه زمان و زمینه‌ای به پلتفرم یا یک کسب‌وکار معرفی شده است؛ سپس در صورت وجود برنامهٔ تشویقی، شرایط پاداش، امتیاز وفاداری و تخفیف را مدیریت می‌کند. ثبت معرفی به وجود پاداش وابسته نیست.

این قابلیت‌ها برای کسب‌وکارهای خدماتی، بازرگانی و کسب‌وکارهای دارای چند قابلیت، مشترک هستند. Growth نوع کسب‌وکار تعریف نمی‌کند.

## بخش‌های مورد انتظار

| بخش مستقل در این ریپو | مسئولیت |
| --- | --- |
| Referral & Attribution | کد و لینک معرفی، سابقهٔ دعوت، انتساب جذب پلتفرمی و معرفی به هر کسب‌وکار، تاریخچه و اصلاحات |
| Rewards & Loyalty | قواعد احراز پاداش، دفتر گردش امتیاز، مصرف، انقضا و برگشت، سطوح وفاداری |
| Promotions | کمپین، کوپن، تخفیف، شرایط احراز، سقف و بودجه، رزرو و مصرف و آزادسازی سهم استفاده |

هر بخش قرارداد عمومی، قواعد، داده و نسخهٔ سیاست خود را دارد. یک ریپو الزاماً به معنی یک ماژول معماری یا یک سرویس با استقرار مستقل نیست.

## اصل اساسی معرفی

معرف اولیهٔ یک فرد به پلتفرم از معرف او نزد هر کسب‌وکار جداست:

```text
علی ← رضا: معرفی به پلتفرم
علی ← مریم: معرفی به کسب‌وکار آراز
علی ← حسن: معرفی به کسب‌وکار ب
```

هر رابطه تاریخ و شواهد مستقل دارد. دعوت جدید، سابقهٔ قبلی را بازنویسی نمی‌کند. ارسال‌کنندهٔ دعوت، معرف و کسب‌وکار حامی نیز می‌توانند متفاوت باشند.

## اسناد مرجع این ریپو

- [دامنه، مالکیت و مرز ماژول‌ها](docs/SCOPE.md)
- [مدل معرفی و تاریخچهٔ انتساب](docs/REFERRAL_ATTRIBUTION.md)
- [قراردادهای پیشنهادی و قواعد یکپارچه‌سازی](docs/INTEGRATION.md)
- [مراحل پیاده‌سازی و معیارهای پذیرش](docs/ROADMAP.md)
- [تصمیم معماری استقلال Growth](docs/adr/0001-growth-boundaries.md)

قراردادهای ورودی در [referral-attribution-v1.schema.json](contracts/referral-attribution-v1.schema.json) و [referral-attribution-v2.schema.json](contracts/referral-attribution-v2.schema.json) نگهداری می‌شوند. v2 برای ارسال owner service، purpose دعوت را صریح می‌کند. receiver داخلی فقط Development/Testing و loopback است؛ این کد endpoint عمومی یا مجوز انتشار Identity نیست.

## اجرای محلی

نیازمندی: Node.js و PostgreSQL اختصاصی آزمون. فرمان‌های زیر را از ریشهٔ این ریپو اجرا کنید:

```powershell
npm ci
npm test
```

برای اجرای receiver محلی، پس از تنظیم مقادیر خصوصی خارج از فایل‌های tracked:

```powershell
$env:GROWTH_ENVIRONMENT = "Testing"
$env:GROWTH_DATABASE_URL = "<dedicated Growth runtime connection>"
$env:GROWTH_PLATFORM_ID = "<platform UUID>"
$env:GROWTH_IDENTITY_SOURCE_KEY = "<Identity base64url 32-byte key>"
$env:GROWTH_BUSINESS_SOURCE_KEY = "<Business base64url 32-byte key>"
npm run serve:events
```

کلیدهای Identity/Business باید جدا باشند. Identity از
`Identity:GrowthAttributionDeliveryEnabled`, `Identity:GrowthPlatformId`,
`Identity:GrowthEventsOrigin` و `Identity:GrowthSourceKey` استفاده می‌کند.
Business host از `BUSINESS_GROWTH_DELIVERY_ENABLED`,
`BUSINESS_GROWTH_PLATFORM_ID`, `BUSINESS_GROWTH_EVENTS_ORIGIN` و
`BUSINESS_GROWTH_SOURCE_KEY` استفاده می‌کند. این flagها پیش‌فرض خاموش‌اند و
فقط در Development/Testing قابل استفاده‌اند. راهنمای جزئیات قرارداد و retry در
[INTEGRATION](docs/INTEGRATION.md) است.

آزمون PostgreSQL فقط به `smartcore_growth_test` متصل می‌شود و در صورت نبود
`GROWTH_TEST_DATABASE_URL` صریحاً skip می‌شود. migration به اتصال جداگانهٔ
`GROWTH_MIGRATION_DATABASE_URL` با نقش محدود نیاز دارد:

```powershell
$env:GROWTH_MIGRATION_DATABASE_URL = "<restricted migration connection>"
npm run migrate
$env:GROWTH_TEST_DATABASE_URL = "<runtime login for smartcore_growth_test>"
npm run test:postgres
```

پیش از اجرا، DBA باید database آزمون را جداگانه بسازد و نقش‌های محدود
`smartcore_growth_migrator`, `smartcore_growth_runtime` (بدون LOGIN)، و
`smartcore_growth_runtime_login` را ایجاد کند. Migrator فقط به `CONNECT` و
`CREATE` روی همان database نیاز دارد؛ runtime login عضو ارث‌برندهٔ نقش runtime
است. خود migration نقش یا database نمی‌سازد. runtime و login نباید superuser
یا `BYPASSRLS` باشند و migrator نیز نباید مجوز ساخت role/database یا replication
داشته باشد.
فایل [.env.example](.env.example) فقط نام متغیرها را نشان می‌دهد؛ credential را
در فایل tracked ذخیره نکنید.

`npm run migrate` نسخه و checksum هر migration را در
`growth.schema_versions` ثبت می‌کند و تغییر فایل migration اجراشده را رد می‌کند.

## خارج از دامنه

هویت و ورود، عضویت و دسترسی کسب‌وکار، تأیید معرف برای اجازهٔ معامله، سفارش، پرداخت و تسویه، تحویل پیام و امتیاز اعتبار یا ستاره و نظر، در دامنه‌های مالک خود باقی می‌مانند. امتیاز وفاداری با امتیاز اعتبار یکی نیست.

## منشأ و وابستگی‌ها

- [SmartCorePlatform](https://github.com/amirfassadi/SmartCorePlatform): معماری و هماهنگی؛ استانداردهای ماژول و قراردادهای مشترک.
- [SmartCoreIdentity](https://github.com/amirfassadi/SmartCoreIdentity): Person و ثبت‌نام و احراز هویت.
- [SmartCoreBusiness](https://github.com/amirfassadi/SmartCoreBusiness): Business، رابطهٔ فرد با کسب‌وکار، دعوت عضویت و سیاست تأیید.
- SmartCoreBusinessCapability: رخدادهای معتبر عملیات خدماتی و بازرگانی و اعمال تخفیف بر سفارش.
- SmartCoreFinance: پرداخت، اعتبار پولی و تسویه؛ SmartCoreCommunication: تحویل پیام.
- [SmartCoreServiceBusiness](https://github.com/amirfassadi/SmartCoreServiceBusiness): مرجع قدیمی برای استفادهٔ مجدد از طراحی و کد؛ مالک فعال دامنه نیست.
- [SmartCoreIOT](https://github.com/amirfassadi/SmartCoreIOT): دارای کد اولیهٔ معرفی در ثبت‌نام؛ نیازمند بررسی و مهاجرت تدریجی.

وجود این مستندات و برش داخلی به معنی مهاجرت داده یا تغییر قرارداد هیچ‌یک از ریپوهای دیگر نیست. برای جزئیات [مرز integration](docs/INTEGRATION.md) و وضعیت [roadmap](docs/ROADMAP.md) را ببینید.
