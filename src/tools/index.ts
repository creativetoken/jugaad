import { authExportSession, authLogin, authSignup } from "./auth";
import { shortcutsExecute, shortcutsList } from "./automation";
import { computer } from "./computer";
import { readConsole, readNetwork } from "./debug";
import { fileUpload, formInput, javascriptTool, resizeWindow, uploadImage } from "./interaction";
import { navigate, tabsClose, tabsContext, tabsCreate } from "./navigation";
import { find, getPageText, readPage } from "./perception";
import { gifCreator, turnAnswerStart, updatePlan } from "./output";
import type { Tool } from "./types";

export const tools: Tool[] = [
  authLogin, authSignup, authExportSession,
  updatePlan, readPage, getPageText, find, computer, formInput, fileUpload, uploadImage, javascriptTool, resizeWindow,
  navigate, tabsContext, tabsCreate, tabsClose, readConsole, readNetwork, gifCreator, shortcutsList, shortcutsExecute, turnAnswerStart,
];
