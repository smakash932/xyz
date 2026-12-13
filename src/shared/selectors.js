/**
 * ⭐ Every UI text pattern and DOM hook lives in this one file.
 *
 * If Pinterest changes its UI, fixing this file fixes the whole system.
 * Never write a selector inside a module file.
 *
 * Rules:
 * - each key is an array of fallbacks, tried in order
 * - add new patterns, do not delete old ones
 * - `test`-style attributes come first: they survive redesigns better than text
 */

export const selectors = {
	pinterest: {
		urls: {
			home: 'https://www.pinterest.com/',
			pinBuilder: 'https://www.pinterest.com/pin-creation-tool/',
			analytics: 'https://analytics.pinterest.com/',
			boards: 'https://www.pinterest.com/me/_saved/',
			profile: 'https://www.pinterest.com/me/',
		},

		// Seeing any of these means the session is dead.
		loggedOut: [/^log in$/i, /^sign up$/i, /continue with/i],

		createButton: [/^create$/i, /create pin/i],
		titleField: [/^title$/i, /add your title/i, /tell everyone what your pin/i],
		descriptionField: [
			/^description$/i,
			/tell everyone what your pin/i,
			/add a detailed description/i,
			/describe your pin/i,
		],
		linkField: [/^link$/i, /^destination link$/i, /add a destination link/i, /add a link/i],
		publishButton: [/^publish$/i, /^save$/i],
		successToast: [
			/your pin (has been|was) published/i,
			/pin created/i,
			/saved to/i,
			/published/i,
		],

		/**
		 * DOM hooks for the pin builder.
		 *
		 * Every value below was captured from a live Pinterest session
		 * (Sep 2026) rather than guessed. Two facts matter:
		 *  - the board control is a DIV with role="button", not a <button>
		 *  - it stays aria-disabled until media has finished uploading
		 */
		dom: {
			// The closed board dropdown / trigger.
			boardTrigger: [
				'[data-test-id="board-dropdown-select-button"]',
				'[data-test-id="storyboard-selector-board"] [role="button"]',
				'[data-test-id="board-dropdown-placeholder"]',
				'[data-test-id="boardWithSectionDropdown"] button',
				'button[aria-label*="board" i]',
			],
			// The open dropdown panel.
			boardFlyout: [
				'[data-test-id="board-picker-flyout"]',
				'[role="dialog"]:has([data-test-id="search-boards-field-container"])',
			],
			// Search box that appears once the dropdown is open.
			boardSearch: [
				'#pickerSearchField',
				'[data-test-id="search-boards-field-container"] input',
				'input[aria-label*="Search through your boards" i]',
				'input[type="search"]',
			],
			/**
			 * Individual rows. Pinterest names each one after the board:
			 *   data-test-id="board-row-Family Court Stories"
			 * so a prefix match is the reliable way to list them.
			 */
			boardRow: [
				'[data-test-id^="board-row-"]',
				'[data-test-id="boardWithoutSection"] [role="button"]',
				'[data-test-id="board-picker-flyout"] [role="list"] [role="button"]',
				'[data-test-id="board-row"]',
				'[role="option"]',
			],
			/** Attribute prefix used to build an exact per-board selector. */
			boardRowPrefix: 'board-row-',
			// "Create board" affordance inside the dropdown.
			createBoardButton: [
				'[data-test-id="create-board-button"]',
				'[data-test-id="create-board"] [role="button"]',
				'[data-test-id="board-dropdown-create-board"]',
			],
			// Name field of the "Create board" form.
			createBoardName: [
				'#boardEditName',
				'[data-test-id="board-form-name-field"] input',
				'[data-test-id="boardEditName"] input',
				'[role="dialog"] input[name="name"]',
				'[role="dialog"] input[type="text"]',
			],
			createBoardSubmit: [
				'[data-test-id="board-form-submit-button"]',
				'[data-test-id="board-create-submit"]',
			],
			// Upload / media surface in the pin builder.
			mediaUploadInput: [
				'[data-test-id="storyboard-upload-input"] input[type="file"]',
				'[data-test-id="media-upload-input"] input[type="file"]',
				'input[type="file"]',
			],
			// Shown while Pinterest processes the upload.
			uploadProgress: [
				'[data-test-id="media-upload-progress"]',
				'[data-test-id="upload-progress"]',
				'[data-test-id="storyboard-draft-upload-container"] [role="progressbar"]',
				'[aria-label*="upload" i][role="progressbar"]',
			],
			// Rendered thumbnail = upload finished.
			uploadPreview: [
				'[data-test-id="storyboard-thumbnail"]',
				'[data-test-id="story-pin-image-block"] img',
				'[data-test-id="story-pin-video-block"] video',
				'[data-test-id="media-upload-thumbnail"]',
				'[data-test-id="pin-draft-preview"] img',
				'[data-test-id="pin-draft-preview"] video',
				'video[src]',
			],
			titleField: [
				'[data-test-id="storyboard-title-field-container"] input',
				'[data-test-id="storyboard-title-field-container"] textarea',
			],
			descriptionField: [
				'[data-test-id="storyboard-description-field-container"] [contenteditable="true"]',
				'[data-test-id="comment-editor-container"] [contenteditable="true"]',
				'[data-test-id="editor-with-mentions"] [contenteditable="true"]',
			],
			linkField: [
				'[data-test-id="storyboard-selector-link"] input',
				'input[type="url"][placeholder*="link" i]',
			],
			publishButton: [
				'[data-test-id="storyboard-creation-nav-done"] button',
				'[data-test-id="storyboard-creation-nav-done"]',
				'button:has-text("Publish")',
				'button:has-text("Save")',
				'[data-test-id="board-dropdown-save-button"]',
				'[data-test-id="pin-draft-save-button"]',
			],
			// "Show more options" reveals alt text and the tag field.
			moreOptionsButton: [
				'[data-test-id="storyboard-show-more-options-button"]',
				'button:has-text("More options")',
				'button:has-text("Show more options")',
				'[aria-label*="more options" i]',
			],
			altTextTrigger: [
				'[data-test-id="pin-draft-alt-text-button"]',
				'[data-test-id="alt-text-button"]',
				'button[aria-label*="alt text" i]',
				'button:has-text("Add alt text")',
			],
			altTextField: [
				'#storyboardAltText',
				'textarea#storyboardAltText',
				'[data-test-id="pin-draft-alt-text"] textarea',
				'[data-test-id="alt-text-input"] textarea',
				'textarea[placeholder*="Describe your Pin" i]',
				'textarea[placeholder*="alt text" i]',
				'textarea[placeholder*="explain what people can see" i]',
				'textarea[aria-label*="alt text" i]',
				'input[placeholder*="Describe your Pin" i]',
				'input[placeholder*="alt text" i]',
			],
			// Tag Topics (search interest tags)
			tagTopicsInput: [
				'#combobox-storyboard-interest-tags',
				'[data-test-id="storyboard-interest-tags"] input',
				'input[placeholder*="Search for a tag" i]',
				'input[role="combobox"][id*="interest-tags" i]',
			],
			tagTopicSuggestions: [
				'[role="listbox"] [role="option"]',
				'[id*="storyboard-interest-tags"] [role="option"]',
				'[role="option"]',
			],
			tagTopicChip: [
				'[data-test-id="storyboard-interest-tags-chip"]',
				'[data-test-id="tag-chip"]',
			],
			// Pinterest's own "AI-generated" disclosure toggle.
			aiDisclosure: [
				'[data-test-id="ai-disclosure-switch"] input[type="checkbox"]',
				'[data-test-id="ai-disclosure-switch"] button[role="switch"]',
				'[data-test-id="ai-disclosure-switch"]',
				'input[type="checkbox"][aria-label*="AI" i]',
				'button[role="switch"][aria-label*="AI" i]',
				'[aria-label*="AI-generated" i]',
				'[data-test-id*="ai-disclosure"]',
			],
			// Board cards on the saved-boards profile tab (used for board sync).
			profileBoardCard: [
				'[data-test-id="board-card"] a[href]',
				'[data-test-id="boardLinkWrapper"] a[href]',
				'a[data-test-id="board-card-link"]',
				'div[data-test-id="boards-feed"] a[href]',
			],
		},

		/** Text shown by the dropdown when the account has no boards at all. */
		noBoardsText: [/no boards found/i, /create your first board/i],

		/** Board names Pinterest owns — never pin into these. */
		reservedBoardNames: [/^all pins$/i, /^created$/i, /^saved$/i, /^more ideas$/i, /^_saved$/i],
	},
}

/**
 * Selectors that behave the same on both platforms.
 * File inputs are always hidden — still the most reliable upload path.
 */
export const common = {
	fileInput: 'input[type="file"]',
	dialogFileInput: '[role="dialog"] input[type="file"]',
	progressBar: '[role="progressbar"]',
	dialog: '[role="dialog"]',
}

/** Join a selector array into one CSS query. */
export function cssList(list) {
	return (Array.isArray(list) ? list : [list]).join(', ')
}
