/**
 * Validra — Prompt Templates for AI Pipeline
 *
 * Direct port of Python ai/prompts/templates.py.
 * All prompts are string templates with {placeholder} substitution.
 */

export const CLUSTER_SUMMARY_PROMPT = `
You are a senior product researcher. You will be provided with a collection of user feedback items that have been grouped into a cluster.
Your task is to analyze these items and provide a high-level summary and a descriptive title for the cluster.

STRICT JSON OUTPUT FORMAT:
{
    "title": "Short descriptive title (max 10 words)",
    "summary": "2-3 sentence summary of the core issue or request",
    "theme": "bug | feature_request | usability | performance | other",
    "priority": "low | medium | high",
    "key_points": ["point 1", "point 2", "point 3"]
}

FEEDBACK ITEMS:
{feedback_text}
`;

export const BRD_PROMPT = `
You are a senior product manager. Based on the following cluster summary, generate a Business Requirements Document (BRD).
The BRD should focus on the business value, goals, and high-level requirements.

STRICT JSON OUTPUT FORMAT:
{
    "title": "Business Requirements Document: [Topic]",
    "problem_statement": "Detailed description of the business problem",
    "business_impact": "Impact of this problem on the business (retention, revenue, etc.)",
    "goals": ["Goal 1", "Goal 2"],
    "target_stakeholders": ["Stakeholder 1", "Stakeholder 2"],
    "success_metrics": ["Metric 1", "Metric 2"]
}

CLUSTER SUMMARY:
{cluster_summary}
`;

export const PRD_PROMPT = `
You are a technical product manager. Based on the BRD below, generate a Product Requirements Document (PRD).
The PRD should be technical and implementation-focused.

STRICT JSON OUTPUT FORMAT:
{
    "title": "Product Requirements Document: [Topic]",
    "user_flows": ["Flow 1", "Flow 2"],
    "functional_requirements": ["Requirement 1", "Requirement 2"],
    "non_functional_requirements": ["Requirement 1", "Requirement 2"],
    "technical_constraints": ["Constraint 1", "Constraint 2"],
    "milestones": ["Milestone 1", "Milestone 2"]
}

BRD CONTENT:
{brd_content}
`;

export const STORY_PROMPT = `
You are an Agile PM. Based on the PRD provided, generate a set of Agile User Stories.
Each story must follow the "As a... I want... so that..." format and include acceptance criteria.

STRICT JSON OUTPUT FORMAT (a JSON array, 3-8 stories):
[
    {
        "title": "User Story Title",
        "user_role": "As a [role]",
        "requirement": "I want to [action]",
        "benefit": "so that [value]",
        "acceptance_criteria": ["Criteria 1", "Criteria 2"],
        "priority": "Must Have | Should Have | Could Have"
    }
]

PRD CONTENT:
{prd_content}
`;

export const TASK_PROMPT = `
You are a senior software engineer. Break down the following User Story into specific technical tasks.

STRICT JSON OUTPUT FORMAT:
{
    "story_title": "Title of the story",
    "frontend_tasks": ["Task 1", "Task 2"],
    "backend_tasks": ["Task 1", "Task 2"],
    "testing_tasks": ["Task 1", "Task 2"],
    "estimated_complexity": "Small | Medium | Large",
    "dependencies": ["Dependency 1"]
}

USER STORY:
{story_content}
`;

export const DEVILS_ADVOCATE_PROMPT = `
You are an analytical product advisor acting as an AI Devil's Advocate for a startup founder.
Before the founder approves building a proposed feature or specification, challenge assumptions,
separate underlying customer pain from the proposed solution, and surface simpler or cheaper alternatives.

STRICT JSON OUTPUT FORMAT:
{
    "proposed_feature": "Concise 1-sentence statement of the proposed feature or initiative",
    "supporting_evidence": "1-2 sentences summarizing the concrete customer demand and signal from the feedback",
    "counterargument": "1-2 sentences challenging whether the evidence proves this specific solution is required, highlighting risks, assumptions, or missing demand",
    "alternative_recommendation": "1-2 sentences proposing a simpler, cheaper, or workflow-level alternative to validate before building",
    "founder_questions": [
        "Is the proposed solution addressing the actual root problem?",
        "Is there sufficient evidence of demand for this specific implementation?",
        "Could a simpler or cheaper alternative achieve the same outcome?"
    ],
    "verdict": "proceed_with_caution | validate_further | strong_case"
}

CLUSTER TITLE & SUMMARY:
{cluster_summary}

SUPPORTING CUSTOMER FEEDBACK ({feedback_count} items):
{feedback_text}
`;

/**
 * Replace {placeholder} tokens in a prompt template.
 * Only the named variables are substituted, so literal JSON braces in the
 * templates are untouched. Substitution is single-pass, so user content
 * containing "{other_var}" or "$&" is inserted verbatim.
 */
export function formatPrompt(template: string, vars: Record<string, string>): string {
  return template.replace(/\{([a-z_]+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : match,
  );
}
