// Branded emails in Arabic (Egyptian, right-to-left) and English. Other app
// languages fall back to English until they're translated.

export type EmailTemplate = 'VERIFY_EMAIL' | 'PASSWORD_RESET' | 'PASSWORD_CHANGED' | 'ADMIN_LOGIN' | 'SHOP_APPROVED' | 'SHOP_REJECTED' | 'SHOP_SUSPENDED' | 'SHOP_ORDER' | 'CREATOR_APPROVED' | 'CREATOR_REJECTED' | 'CREATOR_SUSPENDED' | 'TITLE_APPROVED' | 'TITLE_REJECTED' | 'TITLE_REMOVED' | 'TEST';

interface Copy {
  subject: string;
  title: string;
  intro: string;
  codeLabel?: string;
  button?: string;
  outro: string;
}

const COPY: Record<'ar' | 'en', Record<EmailTemplate, (minutes: number, subject: string) => Copy>> = {
  en: {
    VERIFY_EMAIL: (m) => ({
      subject: 'Your Mangawy code',
      title: 'Confirm your email',
      intro: 'Welcome to Mangawy! Enter this code in the app to confirm your email:',
      codeLabel: `The code expires in ${m} minutes.`,
      button: 'Or confirm with one tap',
      outro: 'If you didn’t create a Mangawy account, you can ignore this email.',
    }),
    PASSWORD_RESET: (m) => ({
      subject: 'Reset your Mangawy password',
      title: 'Reset your password',
      intro: 'Use this code to choose a new password:',
      codeLabel: `The code expires in ${m} minutes.`,
      button: 'Or reset it on the website',
      outro: 'If you didn’t ask for this, ignore this email. Your password stays the same.',
    }),
    PASSWORD_CHANGED: () => ({
      subject: 'Your Mangawy password was changed',
      title: 'Password changed',
      intro: 'Your Mangawy password was just changed and other devices were signed out.',
      outro: 'If this wasn’t you, reset your password right away and contact support.',
    }),
    ADMIN_LOGIN: (m) => ({
      subject: 'Mangawy admin sign-in code',
      title: 'Admin dashboard sign-in',
      intro: 'Someone entered the right password for the Mangawy admin dashboard. Enter this code to finish signing in:',
      codeLabel: `The code expires in ${m} minutes.`,
      outro: 'If this wasn’t you, don’t share the code and change the admin password right away.',
    }),
    SHOP_APPROVED: (_m, shop) => ({
      subject: `${shop} is open on Mangawy`,
      title: 'Your shop is verified',
      intro: `Good news! Mangawy verified ${shop}. You can now add products from your shop page on the website.`,
      outro: 'We’ll email you when a customer orders.',
    }),
    SHOP_REJECTED: (_m, shop) => ({
      subject: `${shop} needs changes`,
      title: 'Your shop needs changes',
      intro: `We couldn’t verify ${shop} yet. The reason:`,
      outro: 'Fix the details on your shop page and send it for review again.',
    }),
    SHOP_SUSPENDED: (_m, shop) => ({
      subject: `${shop} was suspended`,
      title: 'Your shop is suspended',
      intro: `Mangawy suspended ${shop}, so its products are hidden for now. The reason:`,
      outro: 'Please finish the orders you already have. Reply to this email if you think this is a mistake.',
    }),
    SHOP_ORDER: (_m, shop) => ({
      subject: `New order for ${shop}`,
      title: 'You have a new order',
      intro: `A customer ordered from ${shop} on Mangawy:`,
      outro: 'Open your shop page on the website to see the address and confirm the order. The customer pays in cash on delivery.',
    }),
    CREATOR_APPROVED: (_m, studio) => ({
      subject: `${studio} is on Mangawy`,
      title: 'Your studio is approved',
      intro: `Welcome aboard! Mangawy approved ${studio}. You can now upload your episodes and films from your studio on the website.`,
      outro: 'We’ll email you as soon as your first title is reviewed.',
    }),
    CREATOR_REJECTED: (_m, studio) => ({
      subject: `${studio} needs changes`,
      title: 'Your studio needs changes',
      intro: `We couldn’t approve ${studio} yet. The reason:`,
      outro: 'Fix the profile in your studio and send it again.',
    }),
    CREATOR_SUSPENDED: (_m, studio) => ({
      subject: `${studio} was suspended`,
      title: 'Your studio is suspended',
      intro: `Mangawy suspended ${studio}, so its titles are hidden for now. The reason:`,
      outro: 'Reply to this email if you think this is a mistake.',
    }),
    TITLE_APPROVED: (_m, name) => ({
      subject: `${name} is approved`,
      title: 'Your title is approved',
      intro: `Mangawy approved ${name}. Viewers can watch it on the website and in the app, and episodes with a premiere date open at that time.`,
      outro: 'Follow its views, watch time and comments in your studio.',
    }),
    TITLE_REJECTED: (_m, name) => ({
      subject: `${name} needs changes`,
      title: 'Your title needs changes',
      intro: `We couldn’t publish ${name} yet. The reason:`,
      outro: 'Fix it in your studio and send it for review again.',
    }),
    TITLE_REMOVED: (_m, name) => ({
      subject: `${name} was removed`,
      title: 'Your title was removed',
      intro: `Mangawy took ${name} off the website and the app. The reason:`,
      outro: 'Reply to this email if you think this is a mistake.',
    }),
    TEST: () => ({
      subject: 'Mangawy email works',
      title: 'It works!',
      intro: 'This is a test email from the Mangawy backend. Codes and links will arrive like this.',
      outro: 'You can delete this email.',
    }),
  },
  ar: {
    VERIFY_EMAIL: (m) => ({
      subject: 'كود مانجاوي بتاعك',
      title: 'أكّد إيميلك',
      intro: 'أهلاً بيك في مانجاوي! اكتب الكود ده في التطبيق عشان تأكّد إيميلك:',
      codeLabel: `الكود بينتهي بعد ${m} دقيقة.`,
      button: 'أو أكّد بضغطة واحدة',
      outro: 'لو ما عملتش حساب على مانجاوي، تجاهل الإيميل ده.',
    }),
    PASSWORD_RESET: (m) => ({
      subject: 'غيّر باسورد مانجاوي',
      title: 'غيّر الباسورد',
      intro: 'استخدم الكود ده عشان تختار باسورد جديد:',
      codeLabel: `الكود بينتهي بعد ${m} دقيقة.`,
      button: 'أو غيّره من الموقع',
      outro: 'لو ما طلبتش ده، تجاهل الإيميل. الباسورد بتاعك زي ما هو.',
    }),
    PASSWORD_CHANGED: () => ({
      subject: 'باسورد مانجاوي اتغيّر',
      title: 'الباسورد اتغيّر',
      intro: 'باسورد مانجاوي بتاعك اتغيّر دلوقتي، وخرجنا من الأجهزة التانية.',
      outro: 'لو مش إنت اللي غيّرته، غيّر الباسورد فوراً وكلّم الدعم.',
    }),
    ADMIN_LOGIN: (m) => ({
      subject: 'كود دخول لوحة تحكم مانجاوي',
      title: 'دخول لوحة التحكم',
      intro: 'حد كتب الباسورد الصح للوحة تحكم مانجاوي. اكتب الكود ده عشان تكمّل الدخول:',
      codeLabel: `الكود بينتهي بعد ${m} دقيقة.`,
      outro: 'لو مش إنت، ما تديش الكود لحد وغيّر باسورد الأدمن فوراً.',
    }),
    SHOP_APPROVED: (_m, shop) => ({
      subject: `${shop} فتح على مانجاوي`,
      title: 'محلك اتوثّق',
      intro: `خبر حلو! مانجاوي وثّق ${shop}. تقدر دلوقتي تضيف منتجاتك من صفحة محلك على الموقع.`,
      outro: 'هنبعتلك إيميل لما حد يطلب منك.',
    }),
    SHOP_REJECTED: (_m, shop) => ({
      subject: `${shop} محتاج تعديل`,
      title: 'محلك محتاج تعديل',
      intro: `لسه ما قدرناش نوثّق ${shop}. السبب:`,
      outro: 'عدّل البيانات من صفحة محلك وابعته للمراجعة تاني.',
    }),
    SHOP_SUSPENDED: (_m, shop) => ({
      subject: `${shop} اتوقف مؤقتاً`,
      title: 'محلك متوقف',
      intro: `مانجاوي وقّف ${shop}، فمنتجاته مش ظاهرة دلوقتي. السبب:`,
      outro: 'من فضلك كمّل الطلبات اللي عندك. لو شايف إن ده غلط، رد على الإيميل ده.',
    }),
    SHOP_ORDER: (_m, shop) => ({
      subject: `طلب جديد لـ ${shop}`,
      title: 'عندك طلب جديد',
      intro: `فيه زبون طلب من ${shop} على مانجاوي:`,
      outro: 'افتح صفحة محلك على الموقع عشان تشوف العنوان وتأكّد الطلب. الزبون بيدفع كاش عند الاستلام.',
    }),
    CREATOR_APPROVED: (_m, studio) => ({
      subject: `${studio} بقى على مانجاوي`,
      title: 'الاستوديو بتاعك اتقبل',
      intro: `أهلاً بيك معانا! مانجاوي قبل ${studio}. تقدر دلوقتي ترفع حلقاتك وأفلامك من الاستوديو بتاعك على الموقع.`,
      outro: 'هنبعتلك إيميل أول ما نراجع أول عمل ليك.',
    }),
    CREATOR_REJECTED: (_m, studio) => ({
      subject: `${studio} محتاج تعديل`,
      title: 'الاستوديو بتاعك محتاج تعديل',
      intro: `لسه ما قدرناش نقبل ${studio}. السبب:`,
      outro: 'عدّل البيانات من الاستوديو بتاعك وابعتها تاني.',
    }),
    CREATOR_SUSPENDED: (_m, studio) => ({
      subject: `${studio} اتوقف مؤقتاً`,
      title: 'الاستوديو بتاعك متوقف',
      intro: `مانجاوي وقّف ${studio}، فأعماله مش ظاهرة دلوقتي. السبب:`,
      outro: 'لو شايف إن ده غلط، رد على الإيميل ده.',
    }),
    TITLE_APPROVED: (_m, name) => ({
      subject: `${name} اتقبل`,
      title: 'العمل بتاعك اتقبل',
      intro: `مانجاوي قبل ${name}. الناس تقدر تتفرج عليه على الموقع وفي التطبيق، والحلقات اللي ليها ميعاد عرض هتفتح في ميعادها.`,
      outro: 'تابع المشاهدات ووقت الفرجة والتعليقات من الاستوديو بتاعك.',
    }),
    TITLE_REJECTED: (_m, name) => ({
      subject: `${name} محتاج تعديل`,
      title: 'العمل بتاعك محتاج تعديل',
      intro: `لسه ما قدرناش ننشر ${name}. السبب:`,
      outro: 'عدّله من الاستوديو بتاعك وابعته للمراجعة تاني.',
    }),
    TITLE_REMOVED: (_m, name) => ({
      subject: `${name} اتشال`,
      title: 'العمل بتاعك اتشال',
      intro: `مانجاوي شال ${name} من الموقع والتطبيق. السبب:`,
      outro: 'لو شايف إن ده غلط، رد على الإيميل ده.',
    }),
    TEST: () => ({
      subject: 'إيميل مانجاوي شغال',
      title: 'شغال!',
      intro: 'ده إيميل تجربة من سيرفر مانجاوي. الأكواد واللينكات هتوصل بالشكل ده.',
      outro: 'تقدر تمسح الإيميل ده.',
    }),
  },
};

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function renderEmail(template: EmailTemplate, language: string | undefined, opts: { code?: string; link?: string; minutes?: number; subject?: string; note?: string } = {}) {
  const lang = language === 'ar' ? 'ar' : 'en';
  const c = COPY[lang][template](opts.minutes ?? 10, (opts.subject ?? '').replace(/[\r\n]+/g, ' '));
  const dir = lang === 'ar' ? 'rtl' : 'ltr';
  const align = lang === 'ar' ? 'right' : 'left';

  const text = [c.title, '', c.intro, opts.note ? `\n${opts.note}\n` : '', opts.code ? `\n    ${opts.code}\n` : '', c.codeLabel ?? '', opts.link ? `\n${opts.link}` : '', '', c.outro, '', '— Mangawy']
    .filter((l) => l !== undefined)
    .join('\n');

  const html = `<!doctype html>
<html lang="${lang}" dir="${dir}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(c.subject)}</title></head>
<body style="margin:0;padding:0;background:#05060A;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#05060A;padding:32px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#10131F;border:1px solid #242A40;border-radius:20px;">
        <tr><td style="padding:28px 28px 8px;text-align:center;">
          <div style="font-family:Arial,Helvetica,sans-serif;font-size:24px;font-weight:900;letter-spacing:6px;color:#FFB347;">MANGAWY</div>
        </td></tr>
        <tr><td dir="${dir}" style="padding:8px 28px 28px;font-family:Tahoma,Arial,Helvetica,sans-serif;color:#F4F6FF;text-align:${align};">
          <h1 style="margin:0 0 12px;font-size:22px;">${escape(c.title)}</h1>
          <p style="margin:0 0 20px;font-size:16px;line-height:1.6;color:#C9CEE0;">${escape(c.intro)}</p>
          ${opts.note ? `<p style="margin:0 0 20px;padding:14px 16px;background:#05060A;border:1px solid #242A40;border-radius:14px;font-size:15px;line-height:1.6;color:#FFFFFF;white-space:pre-line;">${escape(opts.note)}</p>` : ''}
          ${
            opts.code
              ? `<div dir="ltr" style="margin:0 0 10px;padding:18px;text-align:center;background:#05060A;border:1px solid #FF7A1A;border-radius:14px;font-family:'Courier New',monospace;font-size:34px;font-weight:700;letter-spacing:12px;color:#FFFFFF;">${escape(opts.code)}</div>
          <p style="margin:0 0 20px;font-size:13px;color:#8A93B2;text-align:center;">${escape(c.codeLabel ?? '')}</p>`
              : ''
          }
          ${
            opts.link && c.button
              ? `<p style="margin:0 0 20px;text-align:center;"><a href="${escape(opts.link)}" style="display:inline-block;padding:12px 22px;border-radius:12px;background:#FF7A1A;color:#05060A;font-weight:700;text-decoration:none;font-size:15px;">${escape(c.button)}</a></p>`
              : ''
          }
          <p style="margin:0;font-size:13px;line-height:1.6;color:#8A93B2;">${escape(c.outro)}</p>
        </td></tr>
      </table>
      <p style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#4D5573;margin:16px 0 0;">© Mangawy</p>
    </td></tr>
  </table>
</body>
</html>`;

  return { subject: c.subject, text, html };
}
