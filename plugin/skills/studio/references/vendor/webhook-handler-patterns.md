<!-- source: hookdeck/webhook-skills@c764bd146110/skills/webhook-handler-patterns/SKILL.md | license: MIT | modified: yes — frontmatter turned into a note (a reference, not a skill); relative links point to hookdeck/webhook-skills at the pinned commit -->
> Original skill `webhook-handler-patterns`: 

# Webhook Handler Patterns

## When to Use This Skill

- Following the correct webhook handler order (verify → parse → handle idempotently)
- Implementing idempotent webhook handlers
- Handling errors and configuring retry behavior
- Understanding framework-specific gotchas (raw body, middleware order)
- Building production-ready webhook infrastructure

## Resources

### Handler Sequence

- [references/handler-sequence.md](https://github.com/hookdeck/webhook-skills/blob/c764bd146110/skills/webhook-handler-patterns/references/handler-sequence.md) - Verify first, parse second, handle idempotently third

### Best Practices

- [references/idempotency.md](https://github.com/hookdeck/webhook-skills/blob/c764bd146110/skills/webhook-handler-patterns/references/idempotency.md) - Prevent duplicate processing
- [references/error-handling.md](https://github.com/hookdeck/webhook-skills/blob/c764bd146110/skills/webhook-handler-patterns/references/error-handling.md) - Return codes, logging, dead letter queues
- [references/retry-logic.md](https://github.com/hookdeck/webhook-skills/blob/c764bd146110/skills/webhook-handler-patterns/references/retry-logic.md) - Provider retry schedules, backoff patterns

### Framework Guides

- [references/frameworks/express.md](https://github.com/hookdeck/webhook-skills/blob/c764bd146110/skills/webhook-handler-patterns/references/frameworks/express.md) - Express.js patterns and gotchas
- [references/frameworks/nextjs.md](https://github.com/hookdeck/webhook-skills/blob/c764bd146110/skills/webhook-handler-patterns/references/frameworks/nextjs.md) - Next.js App Router patterns
- [references/frameworks/fastapi.md](https://github.com/hookdeck/webhook-skills/blob/c764bd146110/skills/webhook-handler-patterns/references/frameworks/fastapi.md) - FastAPI/Python patterns

## Quick Reference

### Handler Sequence

1. **Verify signature first** — Use raw body; reject invalid requests with 4xx.
2. **Parse payload second** — After verification, parse or construct the event.
3. **Handle idempotently third** — Check event ID, then process; return 2xx for duplicates.

See [references/handler-sequence.md](https://github.com/hookdeck/webhook-skills/blob/c764bd146110/skills/webhook-handler-patterns/references/handler-sequence.md) for details and links to provider verification and idempotency patterns.

### Response Codes

| Code | Meaning | Provider Behavior |
|------|---------|-------------------|
| `2xx` | Success | No retry |
| `4xx` | Client error | Usually no retry (except 429) |
| `5xx` | Server error | Retry with backoff |
| `429` | Rate limited | Retry after delay |

### Idempotency Checklist

1. Extract unique event ID from payload
2. Check if event was already processed
3. Process event within transaction
4. Store event ID after successful processing
5. Return success for duplicate events

## Related Skills

- [stripe-webhooks](https://github.com/hookdeck/webhook-skills/tree/c764bd146110/skills/stripe-webhooks) - Stripe payment webhook handling
- [shopify-webhooks](https://github.com/hookdeck/webhook-skills/tree/c764bd146110/skills/shopify-webhooks) - Shopify e-commerce webhook handling
- [github-webhooks](https://github.com/hookdeck/webhook-skills/tree/c764bd146110/skills/github-webhooks) - GitHub repository webhook handling
- [resend-webhooks](https://github.com/hookdeck/webhook-skills/tree/c764bd146110/skills/resend-webhooks) - Resend email webhook handling
- [chargebee-webhooks](https://github.com/hookdeck/webhook-skills/tree/c764bd146110/skills/chargebee-webhooks) - Chargebee billing webhook handling
- [clerk-webhooks](https://github.com/hookdeck/webhook-skills/tree/c764bd146110/skills/clerk-webhooks) - Clerk auth webhook handling
- [elevenlabs-webhooks](https://github.com/hookdeck/webhook-skills/tree/c764bd146110/skills/elevenlabs-webhooks) - ElevenLabs webhook handling
- [openai-webhooks](https://github.com/hookdeck/webhook-skills/tree/c764bd146110/skills/openai-webhooks) - OpenAI webhook handling
- [paddle-webhooks](https://github.com/hookdeck/webhook-skills/tree/c764bd146110/skills/paddle-webhooks) - Paddle billing webhook handling
- [hookdeck-event-gateway](https://github.com/hookdeck/webhook-skills/tree/c764bd146110/skills/hookdeck-event-gateway) - Webhook infrastructure that replaces your queue — guaranteed delivery, automatic retries, replay, rate limiting, and observability for your webhook handlers
