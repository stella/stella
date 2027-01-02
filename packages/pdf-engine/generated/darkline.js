/* @ts-self-types="./darkline.d.ts" */

/**
 * Geometry in displayed page points, measured from the top left.
 */
export class PageLine {
  static __wrap(ptr) {
    const obj = Object.create(PageLine.prototype);
    obj.__wbg_ptr = ptr;
    PageLineFinalization.register(obj, obj.__wbg_ptr, obj);
    return obj;
  }
  __destroy_into_raw() {
    const ptr = this.__wbg_ptr;
    this.__wbg_ptr = 0;
    PageLineFinalization.unregister(this);
    return ptr;
  }
  free() {
    const ptr = this.__destroy_into_raw();
    wasm.__wbg_pageline_free(ptr, 0);
  }
  /**
   * @returns {number}
   */
  get height() {
    const ret = wasm.__wbg_get_pageline_height(this.__wbg_ptr);
    return ret;
  }
  /**
   * @returns {string}
   */
  get text() {
    let deferred1_0;
    let deferred1_1;
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_pageline_text(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      deferred1_0 = r0;
      deferred1_1 = r1;
      return getStringFromWasm0(r0, r1);
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
      wasm.__wbindgen_export3(deferred1_0, deferred1_1, 1);
    }
  }
  /**
   * @returns {number}
   */
  get width() {
    const ret = wasm.__wbg_get_pageline_width(this.__wbg_ptr);
    return ret;
  }
  /**
   * @returns {number}
   */
  get x() {
    const ret = wasm.__wbg_get_pageline_x(this.__wbg_ptr);
    return ret;
  }
  /**
   * @returns {number}
   */
  get y() {
    const ret = wasm.__wbg_get_pageline_y(this.__wbg_ptr);
    return ret;
  }
  /**
   * @param {number} arg0
   */
  set height(arg0) {
    wasm.__wbg_set_pageline_height(this.__wbg_ptr, arg0);
  }
  /**
   * @param {string} arg0
   */
  set text(arg0) {
    const ptr0 = passStringToWasm0(
      arg0,
      wasm.__wbindgen_export,
      wasm.__wbindgen_export2,
    );
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_pageline_text(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * @param {number} arg0
   */
  set width(arg0) {
    wasm.__wbg_set_pageline_width(this.__wbg_ptr, arg0);
  }
  /**
   * @param {number} arg0
   */
  set x(arg0) {
    wasm.__wbg_set_pageline_x(this.__wbg_ptr, arg0);
  }
  /**
   * @param {number} arg0
   */
  set y(arg0) {
    wasm.__wbg_set_pageline_y(this.__wbg_ptr, arg0);
  }
}
if (Symbol.dispose)
  PageLine.prototype[Symbol.dispose] = PageLine.prototype.free;

export class PdfDocument {
  __destroy_into_raw() {
    const ptr = this.__wbg_ptr;
    this.__wbg_ptr = 0;
    PdfDocumentFinalization.unregister(this);
    return ptr;
  }
  free() {
    const ptr = this.__destroy_into_raw();
    wasm.__wbg_pdfdocument_free(ptr, 0);
  }
  /**
   * @param {number} page
   * @returns {boolean}
   */
  canMask(page) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfdocument_canMask(retptr, this.__wbg_ptr, page);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      if (r2) {
        throw takeFromExternrefTable0(r1);
      }
      return r0 !== 0;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} page
   * @param {number} x
   * @param {number} y
   * @returns {number}
   */
  caret(page, x, y) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfdocument_caret(retptr, this.__wbg_ptr, page, x, y);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      if (r2) {
        throw takeFromExternrefTable0(r1);
      }
      return r0 >>> 0;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {boolean}
   */
  get encrypted() {
    const ret = wasm.pdfdocument_encrypted(this.__wbg_ptr);
    return ret !== 0;
  }
  /**
   * @returns {boolean}
   */
  get hasEmbeddedFiles() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfdocument_hasEmbeddedFiles(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      if (r2) {
        throw takeFromExternrefTable0(r1);
      }
      return r0 !== 0;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {boolean}
   */
  get hasXfa() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfdocument_hasXfa(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      if (r2) {
        throw takeFromExternrefTable0(r1);
      }
      return r0 !== 0;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} page
   * @returns {number}
   */
  height(page) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfdocument_height(retptr, this.__wbg_ptr, page);
      var r0 = getDataViewMemory0().getFloat32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      if (r2) {
        throw takeFromExternrefTable0(r1);
      }
      return r0;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} page
   * @returns {PageLine[]}
   */
  lines(page) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfdocument_lines(retptr, this.__wbg_ptr, page);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
      if (r3) {
        throw takeFromExternrefTable0(r2);
      }
      var v1 = getArrayJsValueFromWasm0(r0, r1);
      wasm.__wbindgen_export3(r0, r1 * 4, 4);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {Uint8Array | number[]} bytes
   * @param {string | null} [password]
   */
  constructor(bytes, password) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      let ptr0, len0, ptr1, len1;
      try {
        ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_export);
        len0 = WASM_VECTOR_LEN;
        ptr1 = isLikeNone(password)
          ? 0
          : passStringToWasm0(
              password,
              wasm.__wbindgen_export,
              wasm.__wbindgen_export2,
            );
        len1 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 1, 1);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 1, 1);
        }
        throw e;
      }
      wasm.pdfdocument_new(retptr, ptr0, len0, ptr1, len1);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      if (r2) {
        throw takeFromExternrefTable0(r1);
      }
      this.__wbg_ptr = r0;
      PdfDocumentFinalization.register(this, this.__wbg_ptr, this);
      return this;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {number}
   */
  get pageCount() {
    const ret = wasm.pdfdocument_pageCount(this.__wbg_ptr);
    return ret >>> 0;
  }
  /**
   * @param {number} page
   * @param {number} w
   * @param {number} h
   * @param {boolean} annotations
   * @param {number | null} [viewport_scale]
   * @returns {Uint8Array}
   */
  paint(page, w, h, annotations, viewport_scale) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfdocument_paint(
        retptr,
        this.__wbg_ptr,
        page,
        w,
        h,
        annotations,
        isLikeNone(viewport_scale)
          ? Number.MAX_SAFE_INTEGER
          : Math.fround(viewport_scale),
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
      if (r3) {
        throw takeFromExternrefTable0(r2);
      }
      var v1 = getArrayU8FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 1, 1);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {PortfolioFile[]}
   */
  portfolioFiles() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfdocument_portfolioFiles(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
      if (r3) {
        throw takeFromExternrefTable0(r2);
      }
      var v1 = getArrayJsValueFromWasm0(r0, r1);
      wasm.__wbindgen_export3(r0, r1 * 4, 4);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * The page as `render` draws it, with its text left out.
   * @param {number} page
   * @param {number} w
   * @param {number} h
   * @returns {Uint8Array}
   */
  renderWithoutText(page, w, h) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfdocument_renderWithoutText(retptr, this.__wbg_ptr, page, w, h);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
      if (r3) {
        throw takeFromExternrefTable0(r2);
      }
      var v1 = getArrayU8FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 1, 1);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} page
   * @param {number} w
   * @param {number} h
   * @returns {Uint8Array}
   */
  render(page, w, h) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfdocument_render(retptr, this.__wbg_ptr, page, w, h);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
      if (r3) {
        throw takeFromExternrefTable0(r2);
      }
      var v1 = getArrayU8FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 1, 1);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} page
   * @returns {SearchPage}
   */
  searchPage(page) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfdocument_searchPage(retptr, this.__wbg_ptr, page);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      if (r2) {
        throw takeFromExternrefTable0(r1);
      }
      return SearchPage.__wrap(r0);
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} page
   * @returns {StyledPage}
   */
  styledPage(page) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfdocument_styledPage(retptr, this.__wbg_ptr, page);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      if (r2) {
        throw takeFromExternrefTable0(r1);
      }
      return StyledPage.__wrap(r0);
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} page
   * @returns {string}
   */
  text(page) {
    let deferred2_0;
    let deferred2_1;
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfdocument_text(retptr, this.__wbg_ptr, page);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
      var ptr1 = r0;
      var len1 = r1;
      if (r3) {
        ptr1 = 0;
        len1 = 0;
        throw takeFromExternrefTable0(r2);
      }
      deferred2_0 = ptr1;
      deferred2_1 = len1;
      return getStringFromWasm0(ptr1, len1);
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
      wasm.__wbindgen_export3(deferred2_0, deferred2_1, 1);
    }
  }
  /**
   * @param {number} page
   * @returns {Float64Array}
   */
  transform(page) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfdocument_transform(retptr, this.__wbg_ptr, page);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
      if (r3) {
        throw takeFromExternrefTable0(r2);
      }
      var v1 = getArrayF64FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 8, 8);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} page
   * @returns {ViewLine[]}
   */
  viewLines(page) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfdocument_viewLines(retptr, this.__wbg_ptr, page);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
      if (r3) {
        throw takeFromExternrefTable0(r2);
      }
      var v1 = getArrayJsValueFromWasm0(r0, r1);
      wasm.__wbindgen_export3(r0, r1 * 4, 4);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} page
   * @returns {number}
   */
  width(page) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfdocument_width(retptr, this.__wbg_ptr, page);
      var r0 = getDataViewMemory0().getFloat32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      if (r2) {
        throw takeFromExternrefTable0(r1);
      }
      return r0;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
}
if (Symbol.dispose)
  PdfDocument.prototype[Symbol.dispose] = PdfDocument.prototype.free;

export class PortfolioFile {
  static __wrap(ptr) {
    const obj = Object.create(PortfolioFile.prototype);
    obj.__wbg_ptr = ptr;
    PortfolioFileFinalization.register(obj, obj.__wbg_ptr, obj);
    return obj;
  }
  __destroy_into_raw() {
    const ptr = this.__wbg_ptr;
    this.__wbg_ptr = 0;
    PortfolioFileFinalization.unregister(this);
    return ptr;
  }
  free() {
    const ptr = this.__destroy_into_raw();
    wasm.__wbg_portfoliofile_free(ptr, 0);
  }
  /**
   * @returns {Uint8Array}
   */
  get content() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_portfoliofile_content(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var v1 = getArrayU8FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 1, 1);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {string}
   */
  get filename() {
    let deferred1_0;
    let deferred1_1;
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_portfoliofile_filename(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      deferred1_0 = r0;
      deferred1_1 = r1;
      return getStringFromWasm0(r0, r1);
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
      wasm.__wbindgen_export3(deferred1_0, deferred1_1, 1);
    }
  }
  /**
   * @param {Uint8Array | number[]} arg0
   */
  set content(arg0) {
    const ptr0 = passArray8ToWasm0(arg0, wasm.__wbindgen_export);
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_portfoliofile_content(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * @param {string} arg0
   */
  set filename(arg0) {
    const ptr0 = passStringToWasm0(
      arg0,
      wasm.__wbindgen_export,
      wasm.__wbindgen_export2,
    );
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_portfoliofile_filename(this.__wbg_ptr, ptr0, len0);
  }
}
if (Symbol.dispose)
  PortfolioFile.prototype[Symbol.dispose] = PortfolioFile.prototype.free;

/**
 * Live search uses PDF user space and one rectangle per UTF-16 unit.
 * Keep the text and rectangles together so joining lines cannot shift matches.
 */
export class SearchPage {
  static __wrap(ptr) {
    const obj = Object.create(SearchPage.prototype);
    obj.__wbg_ptr = ptr;
    SearchPageFinalization.register(obj, obj.__wbg_ptr, obj);
    return obj;
  }
  __destroy_into_raw() {
    const ptr = this.__wbg_ptr;
    this.__wbg_ptr = 0;
    SearchPageFinalization.unregister(this);
    return ptr;
  }
  free() {
    const ptr = this.__destroy_into_raw();
    wasm.__wbg_searchpage_free(ptr, 0);
  }
  /**
   * @returns {Float32Array}
   */
  get boxes() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_searchpage_boxes(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var v1 = getArrayF32FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 4, 4);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {string}
   */
  get text() {
    let deferred1_0;
    let deferred1_1;
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_searchpage_text(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      deferred1_0 = r0;
      deferred1_1 = r1;
      return getStringFromWasm0(r0, r1);
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
      wasm.__wbindgen_export3(deferred1_0, deferred1_1, 1);
    }
  }
  /**
   * @param {Float32Array | number[]} arg0
   */
  set boxes(arg0) {
    const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_export);
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_searchpage_boxes(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * @param {string} arg0
   */
  set text(arg0) {
    const ptr0 = passStringToWasm0(
      arg0,
      wasm.__wbindgen_export,
      wasm.__wbindgen_export2,
    );
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_searchpage_text(this.__wbg_ptr, ptr0, len0);
  }
}
if (Symbol.dispose)
  SearchPage.prototype[Symbol.dispose] = SearchPage.prototype.free;

/**
 * Court readers use printed font changes and raised type to locate footnotes.
 * Use positioned glyphs before the viewer joins words and raised indices.
 */
export class StyledPage {
  static __wrap(ptr) {
    const obj = Object.create(StyledPage.prototype);
    obj.__wbg_ptr = ptr;
    StyledPageFinalization.register(obj, obj.__wbg_ptr, obj);
    return obj;
  }
  __destroy_into_raw() {
    const ptr = this.__wbg_ptr;
    this.__wbg_ptr = 0;
    StyledPageFinalization.unregister(this);
    return ptr;
  }
  free() {
    const ptr = this.__destroy_into_raw();
    wasm.__wbg_styledpage_free(ptr, 0);
  }
  /**
   * @returns {string[]}
   */
  get fonts() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_styledpage_fonts(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var v1 = getArrayJsValueFromWasm0(r0, r1);
      wasm.__wbindgen_export3(r0, r1 * 4, 4);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {Float32Array}
   */
  get glyphs() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_styledpage_glyphs(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var v1 = getArrayF32FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 4, 4);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * Left, top, right and bottom of each picture the page draws, from the top left.
   * @returns {Float32Array}
   */
  get images() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_styledpage_images(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var v1 = getArrayF32FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 4, 4);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * By character, the share of its box the drawn letter fills; 0 for signs and where the
   * engine has no outline to draw.
   * @returns {Float32Array}
   */
  get ink() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_styledpage_ink(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var v1 = getArrayF32FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 4, 4);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * By character, 1 for text the page holds without drawing it (render mode 3).
   * @returns {Uint8Array}
   */
  get invisible() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_styledpage_invisible(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var v1 = getArrayU8FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 1, 1);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * By character, the corners of its box in turn, from the top left. A slanted or turned
   * letter fills less than the upright box around it in `glyphs`.
   * @returns {Float32Array}
   */
  get quads() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_styledpage_quads(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var v1 = getArrayF32FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 4, 4);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * By character, the number of the glyph it belongs to, for `linesOf`.
   * @returns {Uint32Array}
   */
  get sources() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_styledpage_sources(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var v1 = getArrayU32FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 4, 4);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {string}
   */
  get text() {
    let deferred1_0;
    let deferred1_1;
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_styledpage_text(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      deferred1_0 = r0;
      deferred1_1 = r1;
      return getStringFromWasm0(r0, r1);
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
      wasm.__wbindgen_export3(deferred1_0, deferred1_1, 1);
    }
  }
  /**
   * What the page holds and does not draw, not in `text`.
   * @returns {WithheldGlyph[]}
   */
  get withheld() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_styledpage_withheld(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var v1 = getArrayJsValueFromWasm0(r0, r1);
      wasm.__wbindgen_export3(r0, r1 * 4, 4);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {string[]} arg0
   */
  set fonts(arg0) {
    const ptr0 = passArrayJsValueToWasm0(arg0, wasm.__wbindgen_export);
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_styledpage_fonts(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * @param {Float32Array | number[]} arg0
   */
  set glyphs(arg0) {
    const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_export);
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_styledpage_glyphs(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * Left, top, right and bottom of each picture the page draws, from the top left.
   * @param {Float32Array | number[]} arg0
   */
  set images(arg0) {
    const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_export);
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_styledpage_images(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * By character, the share of its box the drawn letter fills; 0 for signs and where the
   * engine has no outline to draw.
   * @param {Float32Array | number[]} arg0
   */
  set ink(arg0) {
    const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_export);
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_styledpage_ink(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * By character, 1 for text the page holds without drawing it (render mode 3).
   * @param {Uint8Array | number[]} arg0
   */
  set invisible(arg0) {
    const ptr0 = passArray8ToWasm0(arg0, wasm.__wbindgen_export);
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_styledpage_invisible(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * By character, the corners of its box in turn, from the top left. A slanted or turned
   * letter fills less than the upright box around it in `glyphs`.
   * @param {Float32Array | number[]} arg0
   */
  set quads(arg0) {
    const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_export);
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_styledpage_quads(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * By character, the number of the glyph it belongs to, for `linesOf`.
   * @param {Uint32Array | number[]} arg0
   */
  set sources(arg0) {
    const ptr0 = passArray32ToWasm0(arg0, wasm.__wbindgen_export);
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_styledpage_sources(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * @param {string} arg0
   */
  set text(arg0) {
    const ptr0 = passStringToWasm0(
      arg0,
      wasm.__wbindgen_export,
      wasm.__wbindgen_export2,
    );
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_styledpage_text(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * What the page holds and does not draw, not in `text`.
   * @param {WithheldGlyph[]} arg0
   */
  set withheld(arg0) {
    const ptr0 = passArrayJsValueToWasm0(arg0, wasm.__wbindgen_export);
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_styledpage_withheld(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * The numbered glyphs alone, laid out as lines in reading order.
   * @param {Uint32Array | number[]} numbers
   * @returns {PageLine[]}
   */
  linesOf(numbers) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const ptr0 = passArray32ToWasm0(numbers, wasm.__wbindgen_export);
      const len0 = WASM_VECTOR_LEN;
      wasm.styledpage_linesOf(retptr, this.__wbg_ptr, ptr0, len0);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var v2 = getArrayJsValueFromWasm0(r0, r1);
      wasm.__wbindgen_export3(r0, r1 * 4, 4);
      return v2;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
}
if (Symbol.dispose)
  StyledPage.prototype[Symbol.dispose] = StyledPage.prototype.free;

export class ViewLine {
  static __wrap(ptr) {
    const obj = Object.create(ViewLine.prototype);
    obj.__wbg_ptr = ptr;
    ViewLineFinalization.register(obj, obj.__wbg_ptr, obj);
    return obj;
  }
  __destroy_into_raw() {
    const ptr = this.__wbg_ptr;
    this.__wbg_ptr = 0;
    ViewLineFinalization.unregister(this);
    return ptr;
  }
  free() {
    const ptr = this.__destroy_into_raw();
    wasm.__wbg_viewline_free(ptr, 0);
  }
  /**
   * @returns {number}
   */
  get angle() {
    const ret = wasm.__wbg_get_viewline_angle(this.__wbg_ptr);
    return ret;
  }
  /**
   * @returns {number}
   */
  get height() {
    const ret = wasm.__wbg_get_viewline_height(this.__wbg_ptr);
    return ret;
  }
  /**
   * @returns {string}
   */
  get text() {
    let deferred1_0;
    let deferred1_1;
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_viewline_text(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      deferred1_0 = r0;
      deferred1_1 = r1;
      return getStringFromWasm0(r0, r1);
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
      wasm.__wbindgen_export3(deferred1_0, deferred1_1, 1);
    }
  }
  /**
   * @returns {number}
   */
  get width() {
    const ret = wasm.__wbg_get_viewline_width(this.__wbg_ptr);
    return ret;
  }
  /**
   * @returns {number}
   */
  get x() {
    const ret = wasm.__wbg_get_viewline_x(this.__wbg_ptr);
    return ret;
  }
  /**
   * @returns {number}
   */
  get y() {
    const ret = wasm.__wbg_get_viewline_y(this.__wbg_ptr);
    return ret;
  }
  /**
   * @param {number} arg0
   */
  set angle(arg0) {
    wasm.__wbg_set_viewline_angle(this.__wbg_ptr, arg0);
  }
  /**
   * @param {number} arg0
   */
  set height(arg0) {
    wasm.__wbg_set_viewline_height(this.__wbg_ptr, arg0);
  }
  /**
   * @param {string} arg0
   */
  set text(arg0) {
    const ptr0 = passStringToWasm0(
      arg0,
      wasm.__wbindgen_export,
      wasm.__wbindgen_export2,
    );
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_viewline_text(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * @param {number} arg0
   */
  set width(arg0) {
    wasm.__wbg_set_viewline_width(this.__wbg_ptr, arg0);
  }
  /**
   * @param {number} arg0
   */
  set x(arg0) {
    wasm.__wbg_set_viewline_x(this.__wbg_ptr, arg0);
  }
  /**
   * @param {number} arg0
   */
  set y(arg0) {
    wasm.__wbg_set_viewline_y(this.__wbg_ptr, arg0);
  }
}
if (Symbol.dispose)
  ViewLine.prototype[Symbol.dispose] = ViewLine.prototype.free;

/**
 * Why the page does not draw a glyph it holds.
 * @enum {0 | 1 | 2}
 */
export const Withheld = Object.freeze({
  /**
   * Outside the clip.
   */
  Clipped: 0,
  0: "Clipped",
  /**
   * A shape is painted over it.
   */
  PaintedOver: 1,
  1: "PaintedOver",
  /**
   * Its layer is off.
   */
  LayerOff: 2,
  2: "LayerOff",
});

/**
 * A glyph's box in displayed page points, from the top left.
 */
export class WithheldGlyph {
  static __wrap(ptr) {
    const obj = Object.create(WithheldGlyph.prototype);
    obj.__wbg_ptr = ptr;
    WithheldGlyphFinalization.register(obj, obj.__wbg_ptr, obj);
    return obj;
  }
  static __unwrap(jsValue) {
    if (!(jsValue instanceof WithheldGlyph)) {
      return 0;
    }
    return jsValue.__destroy_into_raw();
  }
  __destroy_into_raw() {
    const ptr = this.__wbg_ptr;
    this.__wbg_ptr = 0;
    WithheldGlyphFinalization.unregister(this);
    return ptr;
  }
  free() {
    const ptr = this.__destroy_into_raw();
    wasm.__wbg_withheldglyph_free(ptr, 0);
  }
  /**
   * @returns {number}
   */
  get height() {
    const ret = wasm.__wbg_get_withheldglyph_height(this.__wbg_ptr);
    return ret;
  }
  /**
   * @returns {Withheld}
   */
  get reason() {
    const ret = wasm.__wbg_get_withheldglyph_reason(this.__wbg_ptr);
    return ret;
  }
  /**
   * Its number, for `StyledPage.linesOf`.
   * @returns {number}
   */
  get source() {
    const ret = wasm.__wbg_get_withheldglyph_source(this.__wbg_ptr);
    return ret >>> 0;
  }
  /**
   * @returns {string}
   */
  get text() {
    let deferred1_0;
    let deferred1_1;
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_withheldglyph_text(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      deferred1_0 = r0;
      deferred1_1 = r1;
      return getStringFromWasm0(r0, r1);
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
      wasm.__wbindgen_export3(deferred1_0, deferred1_1, 1);
    }
  }
  /**
   * @returns {number}
   */
  get width() {
    const ret = wasm.__wbg_get_withheldglyph_width(this.__wbg_ptr);
    return ret;
  }
  /**
   * @returns {number}
   */
  get x() {
    const ret = wasm.__wbg_get_withheldglyph_x(this.__wbg_ptr);
    return ret;
  }
  /**
   * @returns {number}
   */
  get y() {
    const ret = wasm.__wbg_get_withheldglyph_y(this.__wbg_ptr);
    return ret;
  }
  /**
   * @param {number} arg0
   */
  set height(arg0) {
    wasm.__wbg_set_withheldglyph_height(this.__wbg_ptr, arg0);
  }
  /**
   * @param {Withheld} arg0
   */
  set reason(arg0) {
    wasm.__wbg_set_withheldglyph_reason(this.__wbg_ptr, arg0);
  }
  /**
   * Its number, for `StyledPage.linesOf`.
   * @param {number} arg0
   */
  set source(arg0) {
    wasm.__wbg_set_withheldglyph_source(this.__wbg_ptr, arg0);
  }
  /**
   * @param {string} arg0
   */
  set text(arg0) {
    const ptr0 = passStringToWasm0(
      arg0,
      wasm.__wbindgen_export,
      wasm.__wbindgen_export2,
    );
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_withheldglyph_text(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * @param {number} arg0
   */
  set width(arg0) {
    wasm.__wbg_set_withheldglyph_width(this.__wbg_ptr, arg0);
  }
  /**
   * @param {number} arg0
   */
  set x(arg0) {
    wasm.__wbg_set_withheldglyph_x(this.__wbg_ptr, arg0);
  }
  /**
   * @param {number} arg0
   */
  set y(arg0) {
    wasm.__wbg_set_withheldglyph_y(this.__wbg_ptr, arg0);
  }
}
if (Symbol.dispose)
  WithheldGlyph.prototype[Symbol.dispose] = WithheldGlyph.prototype.free;

export function init() {
  wasm.init();
}
function __wbg_get_imports() {
  const import0 = {
    __proto__: null,
    __wbg___wbindgen_rethrow_33f757ec6f087233: function (arg0) {
      throw arg0;
    },
    __wbg___wbindgen_string_get_79aced79d7fa0b56: function (arg0, arg1) {
      const obj = arg1;
      const ret = typeof obj === "string" ? obj : undefined;
      var ptr1 = isLikeNone(ret)
        ? 0
        : passStringToWasm0(
            ret,
            wasm.__wbindgen_export,
            wasm.__wbindgen_export2,
          );
      var len1 = WASM_VECTOR_LEN;
      getDataViewMemory0().setInt32((arg0 >>> 0) + 4 * 1, len1, true);
      getDataViewMemory0().setInt32((arg0 >>> 0) + 4 * 0, ptr1, true);
    },
    __wbg___wbindgen_throw_a69a1cfc42edeaa0: function (arg0, arg1) {
      throw new Error(getStringFromWasm0(arg0, arg1));
    },
    __wbg_pageline_new: function (arg0) {
      const ret = PageLine.__wrap(arg0);
      return ret;
    },
    __wbg_portfoliofile_new: function (arg0) {
      const ret = PortfolioFile.__wrap(arg0);
      return ret;
    },
    __wbg_viewline_new: function (arg0) {
      const ret = ViewLine.__wrap(arg0);
      return ret;
    },
    __wbg_withheldglyph_new: function (arg0) {
      const ret = WithheldGlyph.__wrap(arg0);
      return ret;
    },
    __wbg_withheldglyph_unwrap: function (arg0) {
      const ret = WithheldGlyph.__unwrap(arg0);
      return ret;
    },
    __wbindgen_generic_0000000000000001: function (arg0, arg1) {
      // Cast intrinsic for `Ref(String) -> Externref`.
      const ret = getStringFromWasm0(arg0, arg1);
      return ret;
    },
    __wbindgen_init_externref_table: function () {
      const table = wasm.__wbindgen_externrefs;
      table.set(0, undefined);
      table.set(1024, undefined);
      table.set(1025, null);
      table.set(1026, true);
      table.set(1027, false);
    },
  };
  return {
    __proto__: null,
    "./darkline_bg.js": import0,
  };
}

const PageLineFinalization =
  typeof FinalizationRegistry === "undefined"
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry((ptr) => wasm.__wbg_pageline_free(ptr, 1));
const PdfDocumentFinalization =
  typeof FinalizationRegistry === "undefined"
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry((ptr) => wasm.__wbg_pdfdocument_free(ptr, 1));
const PortfolioFileFinalization =
  typeof FinalizationRegistry === "undefined"
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry((ptr) => wasm.__wbg_portfoliofile_free(ptr, 1));
const SearchPageFinalization =
  typeof FinalizationRegistry === "undefined"
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry((ptr) => wasm.__wbg_searchpage_free(ptr, 1));
const StyledPageFinalization =
  typeof FinalizationRegistry === "undefined"
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry((ptr) => wasm.__wbg_styledpage_free(ptr, 1));
const ViewLineFinalization =
  typeof FinalizationRegistry === "undefined"
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry((ptr) => wasm.__wbg_viewline_free(ptr, 1));
const WithheldGlyphFinalization =
  typeof FinalizationRegistry === "undefined"
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry((ptr) => wasm.__wbg_withheldglyph_free(ptr, 1));

function addToExternrefTable0(obj) {
  const idx = wasm.__wbindgen_export6();
  wasm.__wbindgen_externrefs.set(idx, obj);
  return idx;
}

function getArrayF32FromWasm0(ptr, len) {
  ptr = ptr >>> 0;
  return getFloat32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayF64FromWasm0(ptr, len) {
  ptr = ptr >>> 0;
  return getFloat64ArrayMemory0().subarray(ptr / 8, ptr / 8 + len);
}

function getArrayJsValueFromWasm0(ptr, len) {
  ptr = ptr >>> 0;
  const mem = getDataViewMemory0();
  const result = [];
  for (let i = ptr; i < ptr + 4 * len; i += 4) {
    result.push(wasm.__wbindgen_externrefs.get(mem.getUint32(i, true)));
  }
  wasm.__wbindgen_export4(ptr, len);
  return result;
}

function getArrayU32FromWasm0(ptr, len) {
  ptr = ptr >>> 0;
  return getUint32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayU8FromWasm0(ptr, len) {
  ptr = ptr >>> 0;
  return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedDataViewMemory0 = null;
function getDataViewMemory0() {
  if (
    cachedDataViewMemory0 === null ||
    cachedDataViewMemory0.buffer.detached === true ||
    (cachedDataViewMemory0.buffer.detached === undefined &&
      cachedDataViewMemory0.buffer !== wasm.memory.buffer)
  ) {
    cachedDataViewMemory0 = new DataView(wasm.memory.buffer);
  }
  return cachedDataViewMemory0;
}

let cachedFloat32ArrayMemory0 = null;
function getFloat32ArrayMemory0() {
  if (
    cachedFloat32ArrayMemory0 === null ||
    cachedFloat32ArrayMemory0.byteLength === 0
  ) {
    cachedFloat32ArrayMemory0 = new Float32Array(wasm.memory.buffer);
  }
  return cachedFloat32ArrayMemory0;
}

let cachedFloat64ArrayMemory0 = null;
function getFloat64ArrayMemory0() {
  if (
    cachedFloat64ArrayMemory0 === null ||
    cachedFloat64ArrayMemory0.byteLength === 0
  ) {
    cachedFloat64ArrayMemory0 = new Float64Array(wasm.memory.buffer);
  }
  return cachedFloat64ArrayMemory0;
}

function getStringFromWasm0(ptr, len) {
  ptr = ptr >>> 0;
  if (len <= 12) {
    const mem = getUint8ArrayMemory0();
    const end = ptr + len;
    let str = "";
    let i = ptr;
    for (; i + 4 <= end; i += 4) {
      const a = mem[i],
        b = mem[i + 1],
        c = mem[i + 2],
        d = mem[i + 3];
      if ((a | b | c | d) > 0x7f) break;
      str += String.fromCharCode(a, b, c, d);
    }
    for (; i < end; i++) {
      if (mem[i] > 0x7f) break;
      str += String.fromCharCode(mem[i]);
    }
    if (i === end) return str;
  }
  return decodeText(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

let cachedUint32ArrayMemory0 = null;
function getUint32ArrayMemory0() {
  if (
    cachedUint32ArrayMemory0 === null ||
    cachedUint32ArrayMemory0.byteLength === 0
  ) {
    cachedUint32ArrayMemory0 = new Uint32Array(wasm.memory.buffer);
  }
  return cachedUint32ArrayMemory0;
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
  if (
    cachedUint8ArrayMemory0 === null ||
    cachedUint8ArrayMemory0.byteLength === 0
  ) {
    cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
  }
  return cachedUint8ArrayMemory0;
}

function isLikeNone(x) {
  return x === undefined || x === null;
}

function passArray32ToWasm0(arg, malloc) {
  const ptr = malloc(arg.length * 4, 4) >>> 0;
  getUint32ArrayMemory0().set(arg, ptr / 4);
  WASM_VECTOR_LEN = arg.length;
  return ptr;
}

function passArray8ToWasm0(arg, malloc) {
  const ptr = malloc(arg.length * 1, 1) >>> 0;
  getUint8ArrayMemory0().set(arg, ptr / 1);
  WASM_VECTOR_LEN = arg.length;
  return ptr;
}

function passArrayF32ToWasm0(arg, malloc) {
  const ptr = malloc(arg.length * 4, 4) >>> 0;
  getFloat32ArrayMemory0().set(arg, ptr / 4);
  WASM_VECTOR_LEN = arg.length;
  return ptr;
}

function passArrayJsValueToWasm0(array, malloc) {
  const ptr = malloc(array.length * 4, 4) >>> 0;
  for (let i = 0; i < array.length; i++) {
    const add = addToExternrefTable0(array[i]);
    getDataViewMemory0().setUint32(ptr + 4 * i, add, true);
  }
  WASM_VECTOR_LEN = array.length;
  return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
  if (realloc === undefined) {
    const buf = cachedTextEncoder.encode(arg);
    const ptr = malloc(buf.length, 1) >>> 0;
    getUint8ArrayMemory0()
      .subarray(ptr, ptr + buf.length)
      .set(buf);
    WASM_VECTOR_LEN = buf.length;
    return ptr;
  }

  let len = arg.length;
  let ptr = malloc(len, 1) >>> 0;

  const mem = getUint8ArrayMemory0();

  let offset = 0;

  for (; offset < len; offset++) {
    const code = arg.charCodeAt(offset);
    if (code > 0x7f) break;
    mem[ptr + offset] = code;
  }
  if (offset !== len) {
    if (offset !== 0) {
      arg = arg.slice(offset);
    }
    ptr = realloc(ptr, len, (len = offset + arg.length * 3), 1) >>> 0;
    const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
    const ret = cachedTextEncoder.encodeInto(arg, view);

    offset += ret.written;
    ptr = realloc(ptr, len, offset, 1) >>> 0;
  }

  WASM_VECTOR_LEN = offset;
  return ptr;
}

function takeFromExternrefTable0(idx) {
  const value = wasm.__wbindgen_externrefs.get(idx);
  wasm.__wbindgen_export5(idx);
  return value;
}

let cachedTextDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(bytes) {
  numBytesDecoded += bytes.length;
  if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
    cachedTextDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
    cachedTextDecoder.decode();
    numBytesDecoded = bytes.length;
  }
  return cachedTextDecoder.decode(bytes);
}

const cachedTextEncoder = new TextEncoder();

if (!("encodeInto" in cachedTextEncoder)) {
  cachedTextEncoder.encodeInto = function (arg, view) {
    const buf = cachedTextEncoder.encode(arg);
    view.set(buf);
    return {
      read: arg.length,
      written: buf.length,
    };
  };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
  wasmInstance = instance;
  wasm = instance.exports;
  wasmModule = module;
  cachedDataViewMemory0 = null;
  cachedFloat32ArrayMemory0 = null;
  cachedFloat64ArrayMemory0 = null;
  cachedUint32ArrayMemory0 = null;
  cachedUint8ArrayMemory0 = null;
  wasm.__wbindgen_start();
  return wasm;
}

async function __wbg_load(module, imports) {
  if (typeof Response === "function" && module instanceof Response) {
    if (!module.ok) {
      throw new Error(
        `failed to fetch Wasm: ${module.status} ${module.statusText} fetching '${module.url}'`,
      );
    }

    if (typeof WebAssembly.instantiateStreaming === "function") {
      try {
        return await WebAssembly.instantiateStreaming(module, imports);
      } catch (e) {
        const validResponse = expectedResponseType(module.type);

        if (
          validResponse &&
          module.headers.get("Content-Type") !== "application/wasm"
        ) {
          console.warn(
            "`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n",
            e,
          );
        } else {
          throw e;
        }
      }
    }

    const bytes = await module.arrayBuffer();
    return await WebAssembly.instantiate(bytes, imports);
  } else {
    const instance = await WebAssembly.instantiate(module, imports);

    if (instance instanceof WebAssembly.Instance) {
      return { instance, module };
    } else {
      return instance;
    }
  }

  function expectedResponseType(type) {
    switch (type) {
      case "basic":
      case "cors":
      case "default":
        return true;
    }
    return false;
  }
}

function initSync(module) {
  if (wasm !== undefined) return wasm;

  if (module !== undefined) {
    if (Object.getPrototypeOf(module) === Object.prototype) {
      ({ module } = module);
    } else {
      console.warn(
        "using deprecated parameters for `initSync()`; pass a single object instead",
      );
    }
  }

  const imports = __wbg_get_imports();
  if (!(module instanceof WebAssembly.Module)) {
    module = new WebAssembly.Module(module);
  }
  const instance = new WebAssembly.Instance(module, imports);
  return __wbg_finalize_init(instance, module);
}

let __wbg_init_promise;
async function __wbg_init(module_or_path) {
  if (wasm !== undefined) return wasm;
  if (__wbg_init_promise === undefined) {
    __wbg_init_promise = __wbg_init_once(module_or_path);
    __wbg_init_promise.catch(() => {
      __wbg_init_promise = undefined;
    });
  }
  return __wbg_init_promise;
}

async function __wbg_init_once(module_or_path) {
  if (module_or_path !== undefined) {
    if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
      ({ module_or_path } = module_or_path);
    } else {
      console.warn(
        "using deprecated parameters for the initialization function; pass a single object instead",
      );
    }
  }

  const imports = __wbg_get_imports();

  if (
    typeof module_or_path === "string" ||
    (typeof Request === "function" && module_or_path instanceof Request) ||
    (typeof URL === "function" && module_or_path instanceof URL)
  ) {
    module_or_path = fetch(module_or_path);
  }

  const { instance, module } = await __wbg_load(await module_or_path, imports);

  return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
