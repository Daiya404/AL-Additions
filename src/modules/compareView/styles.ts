/**
 * Stylesheet for Compare View layout, sticky sidebar filter card, sortable column headers,
 * cover thumbnails, loading/empty placeholders, and mobile dropdown breakpoints (<=850px / <=760px).
 */
export const COMPARE_CSS = `
      .content.container.ala-compare-page-container {
        padding-left: 18px !important;
        padding-right: 18px !important;
        max-width: calc(100% - 36px) !important;
        width: 100% !important;
        box-sizing: border-box !important;
      }
      .ala-compare-wrap {
        display: flex;
        gap: 20px;
        align-items: flex-start;
        width: 100%;
        box-sizing: border-box;
        margin-top: 30px;
      }
      .ala-compare-sidebar {
        flex: 0 0 170px;
        width: 170px;
        box-sizing: border-box;
        position: sticky;
        top: 85px;
        z-index: 10;
      }
      .ala-compare-main {
        flex: 1 1 0%;
        min-width: 0;
      }
      .ala-compare-main .compare {
        margin-top: 0 !important;
      }
      .ala-compare-card {
        background: rgb(var(--color-foreground));
        border-radius: 6px;
        padding: 14px 16px;
        color: rgb(var(--color-text));
        font-size: 1.3rem;
        box-shadow: 0 2px 8px rgba(0,0,0,.15);
        box-sizing: border-box;
      }
      .ala-compare-card-title {
        font-size: 1.35rem;
        font-weight: 600;
        margin-bottom: 12px;
        color: rgb(var(--color-text));
        display: flex;
        align-items: center;
        justify-content: space-between;
        user-select: none;
      }
      .ala-compare-card-title::-webkit-details-marker {
        display: none;
      }
      .ala-compare-arrow-icon {
        display: none;
      }
      .ala-compare-active-badge {
        display: none;
        font-size: 1.15rem;
        font-weight: 400;
        color: rgb(var(--color-text-lighter));
        margin-left: auto;
        margin-right: 8px;
      }
      .ala-compare-search-wrap {
        position: relative;
        margin-bottom: 12px;
      }
      .ala-compare-search-input {
        width: 100%;
        box-sizing: border-box;
        background: rgb(var(--color-background));
        color: rgb(var(--color-text));
        border: 1px solid rgba(var(--color-text-lighter), .2);
        border-radius: 4px;
        padding: 6px 24px 6px 8px;
        font: inherit;
        font-size: 1.2rem;
        outline: none;
        transition: border-color .15s ease;
      }
      .ala-compare-search-input::placeholder {
        color: rgb(var(--color-text-lighter));
        opacity: .75;
      }
      .ala-compare-search-input:focus {
        border-color: rgb(var(--color-blue));
      }
      .ala-compare-search-input::-webkit-search-cancel-button {
        display: none;
      }
      .ala-compare-search-clear {
        position: absolute;
        right: 4px;
        top: 50%;
        transform: translateY(-50%);
        width: 18px;
        height: 18px;
        padding: 0;
        border: 0;
        background: transparent;
        color: rgb(var(--color-text-lighter));
        font-size: 15px;
        line-height: 1;
        cursor: pointer;
        border-radius: 50%;
      }
      .ala-compare-search-clear:hover {
        color: rgb(var(--color-text));
      }
      .ala-compare-section-label {
        font-size: 1.05rem;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: .04em;
        color: rgb(var(--color-text-lighter));
        margin-bottom: 8px;
      }
      .ala-compare-status-list {
        display: flex;
        flex-direction: column;
        gap: 9px;
      }
      .ala-compare-presence-list {
        margin-bottom: 12px;
        padding-bottom: 12px;
        border-bottom: 1px solid rgba(var(--color-text-lighter), .15);
      }
      .ala-compare-status-item {
        display: flex;
        align-items: center;
        gap: 9px;
        cursor: pointer;
        user-select: none;
        transition: color .15s ease;
        font-size: 1.3rem;
      }
      .ala-compare-status-item:hover {
        color: rgb(var(--color-blue));
      }
      .ala-compare-status-item.ala-disabled {
        opacity: .5;
        cursor: not-allowed;
      }
      .ala-compare-status-item.ala-disabled:hover {
        color: rgb(var(--color-text));
      }
      .ala-compare-status-item.ala-disabled .ala-compare-cb {
        cursor: not-allowed;
      }
      #ala-compare-table .entry .score.ala-missing,
      #ala-compare-table .entry .status.ala-missing {
        color: rgb(var(--color-text-lighter));
        opacity: .7;
      }
      .ala-compare-cb {
        accent-color: rgb(var(--color-blue));
        width: 15px;
        height: 15px;
        margin: 0;
        cursor: pointer;
      }
      .ala-compare-cb-label {
        flex: 1 1 auto;
      }
      .ala-compare-count {
        font-size: 1.15rem;
        color: rgb(var(--color-text-lighter));
      }
      .ala-compare-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-top: 12px;
        padding-top: 10px;
        border-top: 1px solid rgba(var(--color-text-lighter), .15);
        font-size: 1.2rem;
      }
      .ala-compare-btn-link {
        background: transparent;
        border: 0;
        padding: 0;
        color: rgb(var(--color-text-lighter));
        font: inherit;
        cursor: pointer;
        transition: color .15s ease;
      }
      .ala-compare-btn-link:hover {
        color: rgb(var(--color-blue));
      }
      .ala-compare-dot {
        color: rgb(var(--color-text-lighter));
        opacity: .5;
      }
      .ala-compare-load-indicator {
        margin-top: 10px;
        padding-top: 8px;
        border-top: 1px solid rgba(var(--color-text-lighter), .12);
        font-size: 1.15rem;
        color: rgb(var(--color-text-lighter));
        display: flex;
        align-items: center;
        gap: 7px;
      }
      .ala-compare-spinner {
        width: 12px;
        height: 12px;
        border: 2px solid rgba(var(--color-text-lighter), .25);
        border-top-color: rgb(var(--color-blue));
        border-radius: 50%;
        animation: ala-compare-spin .7s linear infinite;
        flex-shrink: 0;
        display: inline-block;
      }
      @keyframes ala-compare-spin {
        to { transform: rotate(360deg); }
      }
      html.ala-compare-suppress-native-empty .compare:not(#ala-compare-table) .no-results,
      .ala-compare-main.ala-is-loading .compare:not(#ala-compare-table) .no-results {
        display: none !important;
      }
      .ala-compare-loading-box {
        width: 100%;
        box-sizing: border-box;
        padding: 40px 20px;
        text-align: center;
        color: rgb(var(--color-text-lighter));
        font-size: 1.4rem;
        background: rgb(var(--color-foreground));
        border-radius: 4px;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 10px;
      }
      .ala-compare-loading-box .ala-compare-spinner {
        width: 16px;
        height: 16px;
      }
      .ala-compare-empty {
        padding: 40px 20px;
        text-align: center;
        color: rgb(var(--color-text-lighter));
        font-size: 1.4rem;
        background: rgb(var(--color-foreground));
        border-radius: 4px;
        margin-top: 12px;
      }
      .compare .entry {
        display: flex !important;
        align-items: stretch !important;
      }
      .compare .entry.ala-hidden {
        display: none !important;
      }
      .compare .entry > div {
        flex: 1 1 0% !important;
        min-width: 0 !important;
        box-sizing: border-box !important;
      }
      .compare .entry > div.title {
        flex: 3.5 3.5 0% !important;
        min-width: 0 !important;
      }
      .entry.header > div {
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .entry.header > div.title {
        justify-content: flex-start;
      }
      #ala-compare-table .entry:not(.header) > div.title.ala-has-cover {
        display: flex;
        align-items: center;
        gap: 8px;
        padding-top: 4px;
        padding-bottom: 4px;
      }
      #ala-compare-table .ala-compare-cover {
        width: 24px;
        height: 34px;
        flex: 0 0 24px;
        object-fit: cover;
        border-radius: 3px;
        display: block;
        background: rgba(var(--color-text-lighter), 0.12);
      }
      #ala-compare-table .entry:not(.header) > div.title.ala-has-cover > a {
        min-width: 0;
        flex: 1 1 auto;
        overflow-wrap: anywhere;
      }
      @media (max-width: 760px) {
        .entry.header > div.status,
        .entry .status {
          display: none !important;
        }
        #ala-compare-table .entry:not(.header) > div.title.ala-has-cover {
          gap: 7px;
          padding-top: 4px;
          padding-bottom: 4px;
        }
        #ala-compare-table .ala-compare-cover {
          width: 20px;
          height: 28px;
          flex-basis: 20px;
        }
      }
      .ala-header-wrap {
        position: relative;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        max-width: 100%;
      }
      .entry.header > div.title .ala-header-wrap {
        justify-content: flex-start;
      }
      .ala-header-label {
        line-height: 1.25;
        text-align: center;
        word-break: break-word;
      }
      .entry.header > div.title .ala-header-label {
        text-align: left;
      }
      .ala-sortable-header {
        cursor: pointer;
        user-select: none;
        transition: background-color .15s ease;
        border-radius: 3px;
      }
      .ala-sortable-header:hover {
        background-color: var(--ala-header-hover-bg, rgba(255, 255, 255, 0.18)) !important;
      }
      .ala-sort-arrow {
        position: absolute;
        left: 100%;
        top: 50%;
        transform: translateY(-50%);
        margin-left: 4px;
        font-size: 11px;
        color: inherit;
        opacity: 0.85;
        user-select: none;
        pointer-events: none;
        white-space: nowrap;
      }

      @media (min-width: 851px) {
        .ala-compare-card-title {
          pointer-events: none;
        }
        .ala-compare-card > .ala-compare-content {
          display: block !important;
        }
      }

      @media (max-width: 850px) {
        .content.container.ala-compare-page-container {
          padding-left: 10px !important;
          padding-right: 10px !important;
          max-width: calc(100% - 20px) !important;
        }
        .ala-compare-wrap {
          flex-direction: column;
          align-items: stretch;
          gap: 16px;
          margin-top: 18px;
        }
        .ala-compare-sidebar {
          width: 100%;
          flex: none;
          position: static;
        }
        .ala-compare-main {
          width: 100%;
          flex: none;
        }
        .ala-compare-card {
          padding: 0;
          overflow: hidden;
        }
        .ala-compare-card-title {
          padding: 12px 14px;
          margin-bottom: 0;
          cursor: pointer;
        }
        .ala-compare-active-badge {
          display: inline-block;
        }
        .ala-compare-arrow-icon {
          display: inline-block;
          font-size: 10px;
          transition: transform .2s ease;
          opacity: .7;
        }
        .ala-compare-card[open] .ala-compare-arrow-icon {
          transform: rotate(180deg);
        }
        .ala-compare-content {
          padding: 10px 14px 14px;
          border-top: 1px solid rgba(var(--color-text-lighter), .12);
        }
        .ala-compare-status-list {
          flex-direction: column;
          gap: 10px;
        }
      }
    `;
