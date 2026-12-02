-- A reserva do evento enquanto o efeito roda. Uma linha PROCESSING antiga é a marca de
-- um processo que caiu no meio, e a reentrega do provedor pode assumi-la.
ALTER TYPE "WebhookEventStatus" ADD VALUE IF NOT EXISTS 'PROCESSING';
