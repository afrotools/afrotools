# Phase: design

Goal: the user has chosen how the app will look on their phone, and that choice has been critiqued,
before any screen is built. An agent designing alone tends to make screens that look generated: safe,
templated, dated. This phase is where that is prevented; fixing it after the build costs far more.

1. **The two optional tools** were offered at the end of the plan. If `impeccable_offered` or
   `playwright_offered` is not `true`, read [tools.md](tools.md) and make its offer for the missing one now.
   Below, "with Impeccable" means that its skill is listed and `impeccable_use` is `yes`; in every other
   case, follow the other path. If the user told you in this conversation that they installed a tool and it
   is not listed, say so in one sentence (a restart may be missing) and go on without it if they prefer.
2. **One question**, in plain words: a look they like (an app they use every day, their shop's colours,
   a logo). If they have none, choose from the business and its people.
3. **The bar**, whoever designs:
   - It must not look older or busier than the apps the user opens every day. Modern here means
     restraint: a calm neutral background, one accent colour for actions only, three or four text sizes,
     spacing from one scale (multiples of 4 px), aligned edges, room to breathe. The content (names,
     amounts, statuses) carries the screen, not decoration.
   - Local identity comes from the content, the language, the currency and at most one colour. No
     traditional pattern (wax, kente, bogolan…) as decoration unless the user asks for it.
   - No purple-blue gradients, no glowing cards, no emoji as icons, no cards inside cards, no stock
     "hero" banner: the screen starts with what the user came to do.
   - Usable where it will be used: text contrast at least 4.5:1; phone first: one column, tap targets at
     least 44 px, the main action reachable with the thumb, forms with the right keyboard
     (`inputmode="numeric"` for amounts and phone numbers); weak connection: no heavy images or video, at
     most one web font, pages that say clearly when something is loading or failed, and that keep what was
     typed; states designed, not left to chance: empty lists, errors, payment pending, payment failed,
     test mode; an action that cannot be undone (cancel a payment, delete, mark delivered, remove an
     account) asks once in the page, saying what it changes, or can be undone right after; everyday
     actions stay one tap.
4. **Two directions to choose from** (one, with `level: quiet`, if the developer asks for one). Make
   two previews of the main screen, each a single static page,
   different enough to be a real choice, not two shades of one design: `docs/preview-a.html` and
   `docs/preview-b.html`, with real content in the user's language (real-looking names, prices in the
   local currency, dates).
   - If the `impeccable` skill is available and `impeccable_use` is `unasked`, ask once whether to use it
     for this phase, recommending it and saying it uses some tokens, and record the answer in
     `impeccable_use`. With Impeccable, have it design both (`/impeccable <request>`, or
     `/impeccable:impeccable <request>` when it is installed as a plugin). Ask it for two static pages,
     `docs/preview-a.html` and `docs/preview-b.html`, and no app code yet. Give it what it needs instead of
     letting it ask the user again: `docs/plan.md`, who uses the app and where, the bar above, and that
     this is an app screen people use to get work done. Answer its questions from the plan and the state
     file yourself; ask the user only what those do not say.
   - Otherwise, design both yourself against the bar, then put each through "The critique grid" below and
     fix every point that fails before the user sees it.

   Show both: screenshots at a phone's width (390 × 844) when you have the browser, otherwise say how to
   open the files (double-click, or on their phone). The user picks one, or asks to mix them. Keep the
   chosen one as `docs/preview.html` and delete the other.
5. **Critique before any code.**
   - With Impeccable: run its critique on `docs/preview.html`
     (`/impeccable critique docs/preview.html`, or `/impeccable:impeccable critique docs/preview.html`).
   - Otherwise: offer a critique by a separate reviewer, saying it uses some tokens, and with a yes run it
     with your agent's subagent tool. Give it
     the file, its screenshot if you have one, the bar above and the critique grid below, not your own
     reasoning; ask what fails, and what looks dated, generic or confusing, most important first. Without a yes or without a subagent tool,
     go through the grid again yourself, on the chosen page, and tell the user it is a self-review, weaker than a separate one.

   Fix what the critique finds, then show the result and say in one or two sentences what changed.
6. **Write the direction** from the chosen preview in `docs/design.md`, short: colours as named values,
   the text sizes, the spacing scale, the main components and the designed states (at least how empty,
   loading, error, pending and success look, one line each: the build phase gives every screen its
   states). If Impeccable wrote a `DESIGN.md`, that is the direction: do not write a second one. With the
   default stack, the build phase puts these values into the theme's variables ([stack.md](stack.md), "On
   the computer"), so name the colours as the theme does (`background`, `primary`, `muted`, `card`,
   `destructive`…), not after what they look like.
7. **Agree**, then record the direction's path and `docs/preview.html` in `.afrotools/studio.md`, set
   `phase: build`, and say in one sentence what the next phase does.

## The critique grid

For a screen designed without Impeccable, here and in the build phase, with or without a browser. Answer each point from the page
itself (its code, and a screenshot when you have one), with what you see, not "yes". Keep these notes to
yourself: tell the user only what changed. Fix what fails and
check those points again; two rounds are enough.

1. **First look.** Someone who has never seen the app can say in three seconds what the screen is for and
   what to tap. One main button, and only one, has the accent colour filled in.
2. **Hierarchy.** What the user came for (an amount, a name, a status) is what stands out most, by size or
   weight. Labels are quieter than the values they name. It still reads in black and white.
3. **Spacing.** Every gap comes from the scale. Things that belong together are closer to each other than
   to the rest. Left edges line up from top to bottom.
4. **Contrast.** Work out the ratio of each text and background pair, greys and button labels included: at
   least 4.5:1. A status is said in words, never by colour alone.
5. **Real content.** A long name, an amount in the millions and a list of twenty lines fit at 390 px and at
   320 px wide, with nothing cut and no sideways scrolling.
6. **States.** Empty says what to do first. An error says what happened and what to do. Pending and failed
   payments cannot be mistaken for paid ones.
7. **Signs of a generated screen.** Remove what is there out of habit: a row of statistics nobody asked
   for, every block in a rounded card with a shadow, an icon on every line, badges everywhere, everything
   centred, a gradient, a welcome sentence or a slogan that says nothing.
8. **Words.** Buttons say what happens ("Send the payment link", not "Submit"). Dates, amounts and currency
   are written as in the user's country.
