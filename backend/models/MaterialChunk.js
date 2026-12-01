import mongoose from 'mongoose';

// A searchable piece of a page (RAG). Chunks never cross pages, so every
// search hit can be cited as one exact page. `embedding` is the meaning
// vector (Gemini embeddings); it is empty when embeddings weren't available,
// and such chunks are still found by keyword search.
//
// Atlas Vector Search index (create once in Atlas, see docs/study.md):
//   name "material_chunk_vector" on collection "materialchunks":
//   { "fields": [
//       { "type": "vector", "path": "embedding", "numDimensions": 768, "similarity": "cosine" },
//       { "type": "filter", "path": "userId" },
//       { "type": "filter", "path": "courseId" } ] }

const MaterialChunkSchema = new mongoose.Schema({
  userId:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  courseId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Course', required: true },
  materialId: { type: mongoose.Schema.Types.ObjectId, ref: 'StudyMaterial', required: true },
  page:       { type: Number, required: true, min: 1 },
  chunkIndex: { type: Number, required: true, min: 0 },   // order within the material
  text:       { type: String, required: true },
  embedding:  { type: [Number], default: undefined },     // unit-length vector, or absent
  embeddingModel: { type: String, default: null },
}, { timestamps: true });

MaterialChunkSchema.index({ userId: 1, courseId: 1 });
MaterialChunkSchema.index({ materialId: 1, chunkIndex: 1 }, { unique: true });

export default mongoose.model('MaterialChunk', MaterialChunkSchema);
