export type DatasetQuestionType =
  | "direct"
  | "paraphrase"
  | "follow_up"
  | "noisy_voice"
  | "multi_passage"
  | "summary"
  | "unanswerable";

export type DatasetHistoryMessage = {
  role: "user" | "assistant";
  content: string;
};

export type DatasetEvidence = {
  quote: string;
  page: number;
};

export type DatasetRow = {
  id: string;
  book: string;
  type: DatasetQuestionType;
  history: DatasetHistoryMessage[];
  question: string;
  evidence: DatasetEvidence[];
  reference_answer: string;
  reviewed: boolean;
};
