-- Comms and reports A-30 (legacy candidate evaluations: `candidate_eval_ques`,
-- `candidate_eval_dept_ques`, `candidate_evaluation`, `candidate_evaluation_answer`, from
-- m230113_065332, m230117_113129 and m230118_130827). Admins keep a bank of questions, each
-- asked in one or more departments; staff evaluate a candidate for one department over a period
-- and rate each question with a written answer. Slice 1 only reads the bank; the evaluation
-- tables are created now so the importer and later slices land on a fixed shape.
--
-- Changes from legacy, by the rule that legacy prod is the benchmark and best practice wins:
-- - Departments were a hardcoded list (1 Sales Associate, 2 IT, 3 Call Centre Agent, 4 Social
--   Media, 5 Outdoor Sales Representative). They stay a fixed code 1..5 here, named in code.
-- - Legacy deleted a question (and its department links) outright. Here a question is retired,
--   never deleted, because answers already given refer to it.
-- - Legacy answers had no order; `position` keeps the order the form asked them in.
-- - The legacy keys are kept, unique, for the importer: `legacy_ceq_uuid`, `legacy_can_eval_uuid`.
CREATE TABLE candidate_evaluation_questions (
 id uuid PRIMARY KEY,
 question text NOT NULL CHECK (question = btrim(question) AND char_length(question) BETWEEN 1 AND 225),
 legacy_ceq_uuid text UNIQUE CHECK (legacy_ceq_uuid IS NULL OR char_length(legacy_ceq_uuid) BETWEEN 1 AND 60),
 created_by_principal_id text REFERENCES principals(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 retired_at timestamptz
);

-- Which departments ask a question (legacy `candidate_eval_dept_ques`, which had no key and
-- could hold the same pair twice; here the pair is the key).
CREATE TABLE candidate_evaluation_question_departments (
 question_id uuid NOT NULL REFERENCES candidate_evaluation_questions(id),
 department smallint NOT NULL CHECK (department BETWEEN 1 AND 5),
 PRIMARY KEY (question_id, department)
);
CREATE INDEX candidate_evaluation_question_departments_department_idx ON candidate_evaluation_question_departments(department, question_id);

-- One evaluation of a candidate for a department over a period (legacy `candidate_evaluation`;
-- start and end dates were required there).
CREATE TABLE candidate_evaluations (
 id uuid PRIMARY KEY,
 person_principal_id text NOT NULL REFERENCES principals(id),
 department smallint NOT NULL CHECK (department BETWEEN 1 AND 5),
 start_date date NOT NULL,
 end_date date NOT NULL CHECK (end_date >= start_date),
 staff_principal_id text REFERENCES principals(id) ON DELETE SET NULL,
 legacy_can_eval_uuid text UNIQUE CHECK (legacy_can_eval_uuid IS NULL OR char_length(legacy_can_eval_uuid) BETWEEN 1 AND 60),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX candidate_evaluations_person_idx ON candidate_evaluations(person_principal_id, created_at DESC);
CREATE INDEX candidate_evaluations_department_idx ON candidate_evaluations(department, created_at DESC);
CREATE INDEX candidate_evaluations_staff_idx ON candidate_evaluations(staff_principal_id, created_at DESC) WHERE staff_principal_id IS NOT NULL;

-- Each answer keeps the question's wording as it was asked (legacy copied it too), so retiring
-- or rewording a question never changes an evaluation already written. Ratings were 1..10.
CREATE TABLE candidate_evaluation_answers (
 evaluation_id uuid NOT NULL REFERENCES candidate_evaluations(id) ON DELETE CASCADE,
 position smallint NOT NULL CHECK (position BETWEEN 1 AND 200),
 question_id uuid NOT NULL REFERENCES candidate_evaluation_questions(id),
 question text NOT NULL CHECK (char_length(question) BETWEEN 1 AND 225),
 answer text NOT NULL CHECK (char_length(answer) BETWEEN 1 AND 10000),
 rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 10),
 PRIMARY KEY (evaluation_id, position),
 UNIQUE (evaluation_id, question_id)
);
CREATE INDEX candidate_evaluation_answers_question_idx ON candidate_evaluation_answers(question_id);
