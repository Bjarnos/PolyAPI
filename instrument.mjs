import * as Sentry from '@sentry/node';

Sentry.init({
  dsn: 'https://c86d469eb428b00772e69ac614650169@o4512431808315392.ingest.de.sentry.io/4512431822405712',
  tracesSampleRate: 1.0,
});
