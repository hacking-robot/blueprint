import { FlagEmbedding } from '@mastra/fastembed'
import { LOCAL_EMBEDDING_MODEL } from '../src/indexing/local-embedding-model'

// Downloads the local embedding model into EMBEDDING_CACHE_DIR. The Dockerfile
// runs it while building the image, so a container never downloads the model
// at start-up and works without a network (D-16).
const cacheDir = process.env.EMBEDDING_CACHE_DIR ?? 'local_cache'
const modelDir = await FlagEmbedding.retrieveModel(LOCAL_EMBEDDING_MODEL, cacheDir, false)
console.log(`embedding model ${LOCAL_EMBEDDING_MODEL} is in ${String(modelDir)}`)
