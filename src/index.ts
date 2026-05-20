import { Hono } from 'hono';
import dossiersWebhookRouter from './router';

const app = new Hono();

app.post('/webhooks', (c) => dossiersWebhookRouter.handle(c.req.raw));

export default app;
