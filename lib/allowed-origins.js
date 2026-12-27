// Shared origin allow-list for the newer serverless endpoints.
// The legacy endpoints keep their own lists; new code should use this module.
export const ALLOWED_ORIGINS = [
    'https://zoona-git-security-products-write-lockdown-sifians-projects.vercel.app',
    'https://zoona-git-security-customer-data-exposure-sifians-projects.vercel.app',
  'https://zoonasd.com',
  'https://www.zoonasd.com',
  'zoonasd.com',
  'https://zoona-git-feature-promo-messages-system-sifians-projects.vercel.app',
  'https://zoona-git-feature-discount-coupons-8518-ef7de1-sifians-projects.vercel.app',
  'https://zoona-git-jules-2721342884738575238-5a4705ea-sifians-projects.vercel.app',
  'https://zoona-git-jules-7250375803931180038-595003bf-sifians-projects.vercel.app',
  'https://zoona-git-remove-all-ads-17040014475127364802-sifians-projects.vercel.app',
  'https://zoona-git-jules-13000984564981705862-1b0a7b19-sifians-projects.vercel.app',
  'https://zoona-git-update-product-modal-ads-9928-3ee806-sifians-projects.vercel.app',
  'https://zoona-git-jules-imagekit-upload-integra-013f82-sifians-projects.vercel.app',
  'https://zoona-git-jules-5953511004896205445-8c60e538-sifians-projects.vercel.app',
  'https://zoona-git-feature-admin-bulk-updater-14-87744e-sifians-projects.vercel.app',
  'https://zoona-git-secure-supabase-keys-77307646-147e2c-sifians-projects.vercel.app',
  'https://zoona-git-indicate-out-of-stock-markete-081854-sifians-projects.vercel.app',
  'https://zoona-git-fix-affiliate-registration-er-d6e282-sifians-projects.vercel.app',
  'https://zoona-git-unique-affiliate-id-generatio-561ea2-sifians-projects.vercel.app',
  'https://zoona-git-tier-commission-and-ui-improv-d14974-sifians-projects.vercel.app',
  'https://zoona-git-login-synchronization-and-secu-5e5d31-sifians-projects.vercel.app',
  'https://zoona-git-secure-tiered-commission-v2-d1be82-sifians-projects.vercel.app',
  'https://zoona-git-fix-admin-login-and-rls-v3-203597-sifians-projects.vercel.app',
  'https://zoona-git-add-marketer-guide-modal-3611-3e20ab-sifians-projects.vercel.app',
  'https://zoona-git-feature-add-fitness-category-1f2a90-sifians-projects.vercel.app',
  'https://zoona-git-feat-add-perfumes-category-11-43fd62-sifians-projects.vercel.app',
  'https://zoona-git-feat-turnstile-and-whatsapp-g-bd6ebc-sifians-projects.vercel.app',
  'https://zoona-git-update-bulk-price-matching-17-2d9de5-sifians-projects.vercel.app',
  'https://zoona-git-fix-home-ads-display-96408452-b26732-sifians-projects.vercel.app',
  'https://zoona-git-fix-bulk-warehouse-note-updat-add481-sifians-projects.vercel.app',
  'https://zoona-git-feat-add-product-hide-option-3ddb43-sifians-projects.vercel.app'
];

export function isAllowedOrigin(origin) {
  if (!origin) return true;
  return ALLOWED_ORIGINS.some(
    (allowed) => origin === allowed || origin.startsWith(allowed + '/')
  );
}

export function setCorsHeaders(req, res) {
  const currentOrigin = req.headers.origin;
  if (currentOrigin && isAllowedOrigin(currentOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', currentOrigin);
  } else {
    res.setHeader('Access-Control-Allow-Origin', 'https://zoonasd.com');
  }
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Date, X-Api-Version'
  );
}
