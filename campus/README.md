# TOBI WORLD WIDE CAMPUS

Independent student-led digital campus platform. Tagline: **Connect. Learn. Discover. Grow.**

## Live services

- Frontend: https://tobi-world-wide-campus.onrender.com
- API: https://tww-campus-api.onrender.com
- Health check: https://tww-campus-api.onrender.com/healthz
- Source branch: `campus-platform`

The platform is an independent student initiative and is not represented as an official University of Ilorin service.

## Implemented

- Responsive navy-and-gold campus dashboard and mobile navigation.
- GPA calculator and local-device study planner.
- Student registration and sign-in with hashed passwords and signed sessions.
- PostgreSQL-backed student accounts, academic resources, announcements and tutor audit records.
- Role-protected administrator endpoints and one-time initial admin bootstrap.
- Admin dashboard for publishing resource links and campus announcements.
- Academic resource search and filtering.
- Private welfare and feedback messages with administrator replies.
- Privacy notice and terms of use (drafts, pending review).
- Searchable opportunities directory for scholarships, internships, fellowships, volunteering, competitions and graduate programmes.
- Administrator publishing workflow for opportunities, with eligibility, deadline, application link, source link and last-verified date.
- AI tutor API integration endpoint using the OpenAI Responses API.
- Health check, Helmet security headers, CORS allowlist, JSON size limit and API rate limiting.
- Initial verified academic source: Faculty of Social Sciences official course outline.

## Deploy architecture

- Render Static Site serves `index.html`.
- Render Node web service runs `server.js`.
- Render PostgreSQL stores users, resources, announcements, tutor questions and app settings.
- `campus/render.yaml` describes the API/database Blueprint and wires the internal PostgreSQL connection.
- GitHub branch `campus-platform` is configured for automatic deployment.

## Environment variables

Required on the API service:
- `DATABASE_URL` — injected from the Render PostgreSQL Blueprint.
- `JWT_SECRET` — private signing secret.
- `ADMIN_BOOTSTRAP_TOKEN` — private, single-use first-admin setup token.
- `CORS_ORIGIN` — allowed frontend origin.
- `NODE_ENV=production`.
- `PAYSTACK_SECRET_KEY` — private Paystack test secret key first; live key only after business verification and operational sign-off.
- `PAYSTACK_CALLBACK_URL` — optional payment return URL; defaults to the deployed campus website callback.

Optional for AI tutoring:
- `OPENAI_API_KEY` — create and add privately in the Render service Environment settings.
- `OPENAI_MODEL` — optional model override; default is `gpt-4.1-mini`.

Never commit secrets to GitHub or paste them into public channels.

## First administrator setup

1. Open the campus website and register your own student account.
2. Open **Admin dashboard**.
3. Enter the email address used for that account and the private `ADMIN_BOOTSTRAP_TOKEN` from the Render API service Environment settings.
4. Activate administrator access. The bootstrap token is single-use.
5. Sign out and sign back in so the browser receives the administrator role.

The initial setup token must be kept private. If it is lost or consumed for the wrong account, rotate it in Render and follow a controlled recovery process.

## Academic resources

The resource library initially links to the official Faculty of Social Sciences course outline:
https://css.socialsciences.unilorin.edu.ng/wp-content/uploads/sites/179/2026/10/FSS-COURSE-OUTLINE.pdf

Administrators can publish additional materials through HTTPS links to files they have permission to distribute. Do not upload copyrighted lecturer notes, past questions or personal student records without the necessary permission. The platform currently stores resource links and metadata; it does not yet provide a durable file-upload/object-storage service.

## AI tutor

The tutor endpoint is implemented but remains inactive until the owner configures an OpenAI API key and billing in the API service's private environment settings. A ChatGPT subscription does not itself supply API credits. Tutor responses are educational assistance, not official university guidance.

## Operational notes

- The current PostgreSQL instance uses Render's free plan and has a 30-day expiry date shown in the Render dashboard. Upgrade or migrate before expiry to avoid losing access to the database.
- Render free web services may spin down after inactivity.
- The AI tutor needs a separately configured API key.
- Add and verify course resources department by department before advertising a complete library.
- Before public launch, complete user acceptance tests, privacy notice, terms, moderation policy, backups and incident-response procedures.
- Do not collect matriculation numbers, results, payment details or other unnecessary sensitive data.


## Current development phase

The opportunities directory is now connected to PostgreSQL. Public users can search and filter published listings. Administrators can publish a listing only when they provide both an HTTPS application link and an HTTPS source/verification link. The directory is a curated information service, not an application intermediary or a guarantee of selection.

Next development areas remain: student marketplace, accommodation, transport, service booking, student collaboration, welfare and feedback workflows, and alumni mentorship. These will be built and tested in separate phases rather than represented as complete before they work.


## Transport and hostel booking foundation

- Public transport trip and hostel room listings require an approved provider and active listing.
- Signed-in students can create reservation holds and view their booking history. Unpaid holds expire after 15 minutes and release their seats/beds.
- Booking records calculate an illustrative 5% platform commission and provider due amount.
- Administrators can add providers (pending by default), approve them after verification, publish trips and hostel rooms, and view booking/payment/commission summaries.
- Paystack checkout initialisation, transaction verification and signed webhook validation are implemented. Checkout remains disabled until `PAYSTACK_SECRET_KEY` is configured privately on Render.
- Late successful payments are not confirmed against expired inventory; the booking is marked cancelled and flagged as requiring a refund.
- Provider payouts, automatic refunds, settlement reconciliation, provider bank verification, and full cancellation/support workflows are **not yet live**. Do not collect real payments until these controls and provider agreements are completed and tested.
- The 5% commission is a development default only; confirm commercial terms with providers and gateway marketplace requirements before launch.
- Seed listings with fictional test providers only. Public listings must not be represented as real or available until providers are vetted and approved.
