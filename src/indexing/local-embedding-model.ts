import { EmbeddingModel } from '@mastra/fastembed'

/**
 * The embedding model of the development environment: a small English model
 * that runs in the process, needs no credentials and works offline. Production
 * uses Amazon Titan Text Embeddings V2 on AWS Bedrock instead (D-09).
 */
export const LOCAL_EMBEDDING_MODEL = EmbeddingModel.BGESmallENV15

export const LOCAL_EMBEDDING_DIMENSIONS = 384
