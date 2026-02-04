# Meeting Notes Processor

Transform messy meeting notes into structured action items, follow-up emails, and summaries using fast, rule-based processing.

## Features

- **Action Items Extraction** - Automatically identifies tasks, owners, priorities, and deadlines using regex patterns
- **Blocker Detection** - Flags blocking issues with high priority
- **Follow-Up Email Generation** - Creates ready-to-send emails in formal or casual tone
- **Meeting Summary** - Generates a structured summary with attendees and key points
- **Optional LLM Refinement** - Boost recall with an optional local LLM layer

## How It Works

The processor uses a rules-first approach:

1. **Baseline Extraction** (~95% precision) - Deterministic regex patterns catch common action item formats:
   - "Sarah needs to review the docs"
   - "Let John update the timeline"
   - "Please Mike fix the bug by Friday"

2. **Blocker Detection** - Identifies blocked tasks and assigns high priority

3. **Priority & Deadline Inference** - Extracts deadlines ("by Friday") and infers priority from keywords ("urgent", "asap")

4. **Optional LLM Refinement** - When enabled, a local LLM can boost recall to ~90% while validation prevents hallucinations

## Installation

```bash
# Clone the repository
git clone https://github.com/YOUR_USERNAME/MeetingNotesProcessor.git
cd MeetingNotesProcessor

# Create and activate virtual environment
python -m venv venv
source venv/bin/activate  # On Windows: venv\Scripts\activate

# Install dependencies
pip install -r requirements.txt
```

## Usage

### Start the Server

```bash
python meeting_notes_server.py
# Server runs on http://127.0.0.1:8801
```

### API Endpoints

#### Health Check
```
GET /health
```

#### Process Meeting Notes
```
POST /process
Content-Type: application/json

{
  "text": "Your meeting notes here...",
  "meeting_type": "Project Review",  // Options: "Standup", "1:1", "Project Review"
  "email_tone": "Formal"             // Options: "Formal", "Casual"
}
```

**Response:**
```json
{
  "action_items_md": "- [ ] Sarah: review budget proposal — Due: Friday\n- [ ] John: finalize presentation",
  "email_text": "Subject: Meeting Follow-up...",
  "summary_text": "MEETING SUMMARY\nDate: 2026-01-25..."
}
```

## Configuration

Environment variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `LLM_ENABLED` | `false` | Enable LLM refinement layer |
| `LLM_URL` | `http://127.0.0.1:8080/completion` | Local LLM endpoint |

## Tech Stack

- **Backend**: FastAPI + Uvicorn
- **Frontend**: React (TypeScript) - runs as a ContextUI workflow window
- **Processing**: Rule-based regex extraction with optional LLM refinement

## License

MIT
