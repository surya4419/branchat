/**
 * Prints the configuration the backend will run with and exits non-zero if it is invalid.
 * Usage: npm run validate
 */
import { config } from '../config/environment';

console.log('Configuration is valid.\n');
console.log('Environment:   ', config.env);
console.log('Port:          ', config.port);
console.log('CORS origin:   ', config.cors.origin);
console.log('Guest mode:    ', config.guest.allowed ? 'enabled' : 'disabled');
console.log('Gemini model:  ', config.gemini.model);
console.log('Embeddings:    ', `${config.gemini.embeddingModel} (${config.gemini.embeddingDimensions} dimensions)`);
console.log('Elasticsearch: ', config.elastic.url ?? 'not configured (memory is stored and searched in MongoDB)');
console.log('Admin API:     ', config.admin.apiKey ? 'enabled' : 'disabled (set ADMIN_API_KEY to enable)');
