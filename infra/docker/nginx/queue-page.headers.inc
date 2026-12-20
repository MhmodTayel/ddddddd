# Security headers shared by every location (add_header is not inherited once a location sets its own).
# Placeholders are substituted at image build time (see static-nginx.Dockerfile).
add_header X-Content-Type-Options "nosniff" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header Permissions-Policy "camera=(), microphone=(), geolocation=(), payment=(), usb=()" always;
add_header Cross-Origin-Opener-Policy "same-origin" always;
add_header Content-Security-Policy "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: __CSP_ASSETS_ORIGIN__; font-src 'self'; connect-src 'self' __CSP_API_ORIGIN__ __CSP_ASSETS_ORIGIN__ https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; frame-ancestors __CSP_FRAME_ANCESTORS__; base-uri 'none'; form-action 'self'; object-src 'none'" always;
