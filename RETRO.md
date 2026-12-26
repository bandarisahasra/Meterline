# Retrospective

## 1. The hardest bug I hit, and how I found it

The hardest bug was saving reports to Supabase. The "Save and share" button showed a link, but the reports table stayed empty and opening the link gave a 404. The server log said `reports_insert_error NO_ROW_RETURNED`: the insert returned neither an error nor a row.

I suspected three things. First, the key: Supabase now has a publishable key and a secret key, and a publishable key cannot write because of row level security. Second, the table: I inserted a test row by hand in the SQL editor to check that the table accepted rows. Third, my own code, which showed a link without confirming that the insert had worked, so I changed it to fail loudly.

What found the cause was printing the start of each environment variable without revealing the secret. The key began with `sb_secret_`, so it was correct, but the URL ended with `/rest/v`. The Supabase client adds that path itself, so my requests went to a wrong address that failed quietly. After I replaced it with the bare project address, rows appeared and the share link opened.

The lesson was to check configuration values before suspecting the code, and to never show a success message before the database confirms the write. The route now checks the insert result and returns an error if no row comes back.

## 2. A decision I reversed during the week

At first the results page recommended the cheapest model that met the minimum quality tier. For a support chatbot on Claude Opus 5.6 (index 65), it recommended Mistral 5 Nano (index 33) and claimed 99% savings, while the top-three table below listed safer models within 20 index points. The page contradicted itself, and a 99% saving looks like a bug to anyone who manages an LLM budget.

I reversed it. The main recommendation is now the first row of the same ranked list: the cheapest eligible model within 20 index points of the current one. The cheaper, weaker option still appears, labelled as a maximum-savings choice with warnings about the quality drop. For the same test, the headline saving fell to 73%, which is far easier to defend.

A smaller reversal came earlier. I first collected model scores from different versions of the Artificial Analysis index, then realised they were not comparable (version 5.1 lowered many scores) and rebuilt the tiers from a single version. In both cases, what changed my mind was looking at the output as a skeptical user would, instead of trusting that the arithmetic was right.

## 3. How my intake prompt evolved

The early version broke on this input: "I use GPT-4o for approximately 1 million input tokens and 500,000 output tokens per month for chatbot responses, content generation, and summarization." It gave monthly totals but no request count, and GPT-4o is not in my model list, which holds only current models.

The early behaviour left the provider empty, suggested a replacement model without making that clear, and could not use the totals properly. A request count cannot be worked out from monthly totals, so any number would have been invented.

I changed three things. The prompt now returns null for anything that cannot be derived exactly, and marks every value as stated or inferred. The code, not the prompt, infers the provider from the model name (GPT-4o is OpenAI), because a simple rule is more reliable than asking the model. Unsupported models keep the original text, shown as "You said: GPT-4o", with a suggested closest model that the user must confirm. The review screen then asks one question, roughly how many requests per month, and computes the per-request averages exactly from the totals. Repeated-prefix and batch shares default to zero with an "assumed" label, so the tool never promises savings the user did not mention.

## 4. How I used AI coding tools

I used Antigravity, an AI coding agent, to write most of the code one stage at a time. I used a Claude chat as a guide for planning, commands and first drafts of documents, which I edited. The Gemini API is used inside the product only for the intake.

I did not trust AI with prices and benchmark scores, which I checked against official pricing pages and the benchmark's own pages; with the customer conversations, which must come from real people; with secrets, which stay in `.env.local` and Vercel; or with the cost math, which is plain tested code.

AI was wrong in three ways that I caught. Antigravity reported that my folder was not a git repository; running `git status` showed it was, on the main branch. The Claude chat suggested Mistral Medium 3.5 as a mid-tier model from third-party price sites, but Mistral's own pricing page did not list it, so I removed it and used models that are listed. And the Gemini intake failed silently until I read the server logs.

I learned to ask for one stage at a time, to run the tests, type-check and lint after every change, and to check any factual claim against its original source.

## 5. Self-rating (1 to 10)

## 5. Self-rating (1 to 10)

- **Discipline: 8.** I committed on five different days and kept a daily build log, but I started the intake a day later than planned and left the customer conversations until the last two days.
- **Code quality: 8.** The cost engine is typed, separated from the pricing data and covered by tests, and CI runs lint, type-check and tests, but some features were built in large steps with an AI tool and I reviewed them after the fact.
- **Design sense: 8.** The results page is clear, with big numbers, warnings and a chart, and it works on mobile, but the visual design is simple and I did not spend time on polish.
- **Problem-solving: 7.** I tracked down a silent Supabase failure and a CI type-check problem by testing one cause at a time, though I needed help narrowing down some of them.
- **Product thinking: 7.** I made the tool say "you're already efficient" and warn about quality drops instead of promising big savings, and I built a share loop, but I had fewer real user conversations than I wanted.
