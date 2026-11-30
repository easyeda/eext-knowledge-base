import type { FeatureExtractionPipeline } from '@huggingface/transformers';
import { mean_pooling, Tensor } from '@huggingface/transformers';
import { LOCAL_EMBEDDING_BATCH_SIZE } from './embedding-defaults';

interface TextPart {
	text: string;
	tokenCount: number;
}

function splitText(text: string, countTokens: (text: string) => number, limit: number): TextPart[] {
	const tokenCount = countTokens(text);
	if (tokenCount <= limit) {
		return [{ text, tokenCount }];
	}

	const middle = Math.floor(text.length / 2);
	const separator = Math.max(text.lastIndexOf('\n', middle - 1), text.lastIndexOf(' ', middle - 1)) + 1;
	let boundary = separator >= Math.max(1, middle / 2) ? separator : middle;
	// Keep a Unicode code point together when there is no nearby separator.
	if ((text.codePointAt(boundary - 1) ?? 0) > 0xFFFF) {
		boundary--;
	}
	if (boundary <= 0 || boundary >= text.length) {
		throw new Error(`Embedding text cannot be split to fit the model input limit of ${limit} tokens.`);
	}
	return [
		...splitText(text.slice(0, boundary), countTokens, limit),
		...splitText(text.slice(boundary), countTokens, limit),
	];
}

export async function embedLocalText(extractor: FeatureExtractionPipeline, documents: string[]): Promise<number[][]> {
	const { tokenizer, model } = extractor;
	// The tokenizer can report an unbounded maximum even when the ONNX model has a fixed limit.
	const limits = [tokenizer.model_max_length, model.config.max_position_embeddings]
		.filter(limit => Number.isSafeInteger(limit) && limit > 0);
	const limit = Math.min(...limits);
	const countTokens = (text: string) => tokenizer.encode(text).length;
	const parts = documents.flatMap((text, index) => splitText(text, countTokens, limit)
		.map(part => ({ ...part, index })));
	const pooledByDocument = documents.map((): Array<{ vector: Tensor; tokenCount: number }> => []);

	for (let offset = 0; offset < parts.length; offset += LOCAL_EMBEDDING_BATCH_SIZE) {
		const batch = parts.slice(offset, offset + LOCAL_EMBEDDING_BATCH_SIZE);
		const inputs = tokenizer(batch.map(part => part.text), {
			padding: true,
			truncation: true,
			max_length: Number.isFinite(limit) ? limit : null,
		});
		const output = await model(inputs);
		const pooled = mean_pooling(output.last_hidden_state ?? output.logits ?? output.token_embeddings, inputs.attention_mask as Tensor);
		batch.forEach(({ index, tokenCount }, row) => {
			pooledByDocument[index].push({ vector: pooled.slice(row), tokenCount });
		});
	}

	return pooledByDocument.map((vectors) => {
		if (vectors.length === 1) {
			return Array.from(vectors[0].vector.normalize(2, -1).data as Float32Array);
		}
		// Keep one vector per original document block for indexing and checkpoint reuse.
		const sum = new Float32Array(vectors[0].vector.size);
		for (const { vector, tokenCount } of vectors) {
			const values = vector.data as Float32Array;
			for (let dimension = 0; dimension < sum.length; dimension++) {
				sum[dimension] += values[dimension] * tokenCount;
			}
		}
		return Array.from(new Tensor('float32', sum, [sum.length]).normalize(2, -1).data as Float32Array);
	});
}
