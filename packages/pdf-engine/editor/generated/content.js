/* @ts-self-types="./content.d.ts" */

/**
 * Edit an existing PDF without reassembling its pages.
 */
export class DocumentEditor {
  static __wrap(ptr) {
    const obj = Object.create(DocumentEditor.prototype);
    obj.__wbg_ptr = ptr;
    DocumentEditorFinalization.register(obj, obj.__wbg_ptr, obj);
    return obj;
  }
  __destroy_into_raw() {
    const ptr = this.__wbg_ptr;
    this.__wbg_ptr = 0;
    DocumentEditorFinalization.unregister(this);
    return ptr;
  }
  free() {
    const ptr = this.__destroy_into_raw();
    wasm.__wbg_documenteditor_free(ptr, 0);
  }
  /**
   * @param {number} page
   * @param {Float64Array | number[]} coords
   * @param {string} id
   * @param {string} name
   * @param {Uint8Array | number[]} bytes
   */
  addImage(page, coords, id, name, bytes) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val5 = +page;
      let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3;
      try {
        ptr0 = passArrayF64ToWasm0(coords, wasm.__wbindgen_export);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passStringToWasm0(
          id,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len1 = WASM_VECTOR_LEN;
        ptr2 = passStringToWasm0(
          name,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len2 = WASM_VECTOR_LEN;
        ptr3 = passArray8ToWasm0(bytes, wasm.__wbindgen_export);
        len3 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr3) {
          wasm.__wbindgen_export3(ptr3, len3 * 1, 1);
        }
        if (ptr2) {
          wasm.__wbindgen_export3(ptr2, len2 * 1, 1);
        }
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 1, 1);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 8, 8);
        }
        throw e;
      }
      wasm.documenteditor_addImage(
        retptr,
        this.__wbg_ptr,
        val5,
        ptr0,
        len0,
        ptr1,
        len1,
        ptr2,
        len2,
        ptr3,
        len3,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} page
   * @param {string} kind
   * @param {Float64Array | number[]} coords
   * @param {Float64Array | number[]} color
   * @param {number} width
   */
  addShape(page, kind, coords, color, width) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val4 = +page;
      const val5 = +width;
      let ptr0, len0, ptr1, len1, ptr2, len2;
      try {
        ptr0 = passStringToWasm0(
          kind,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayF64ToWasm0(coords, wasm.__wbindgen_export);
        len1 = WASM_VECTOR_LEN;
        ptr2 = passArrayF64ToWasm0(color, wasm.__wbindgen_export);
        len2 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr2) {
          wasm.__wbindgen_export3(ptr2, len2 * 8, 8);
        }
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 8, 8);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 1, 1);
        }
        throw e;
      }
      wasm.documenteditor_addShape(
        retptr,
        this.__wbg_ptr,
        val4,
        ptr0,
        len0,
        ptr1,
        len1,
        ptr2,
        len2,
        val5,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} page
   * @param {Float64Array | number[]} coords
   * @param {string} value
   * @param {number} size
   * @param {boolean} bold
   * @param {boolean} italic
   */
  addTextBox(page, coords, value, size, bold, italic) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val3 = +page;
      const val4 = +size;
      const val5 = +bold;
      const val6 = +italic;
      let ptr0, len0, ptr1, len1;
      try {
        ptr0 = passArrayF64ToWasm0(coords, wasm.__wbindgen_export);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passStringToWasm0(
          value,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len1 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 1, 1);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 8, 8);
        }
        throw e;
      }
      wasm.documenteditor_addTextBox(
        retptr,
        this.__wbg_ptr,
        val3,
        ptr0,
        len0,
        ptr1,
        len1,
        val4,
        val5,
        val6,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {boolean}
   */
  annotationsAllowed() {
    const ret = wasm.documenteditor_annotationsAllowed(this.__wbg_ptr);
    return ret !== 0;
  }
  /**
   * @returns {Uint8Array}
   */
  appendEvidence() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.documenteditor_appendEvidence(retptr, this.__wbg_ptr);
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
   * @returns {Uint8Array}
   */
  appendMarks() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.documenteditor_appendMarks(retptr, this.__wbg_ptr);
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
   * @returns {Uint8Array}
   */
  append() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.documenteditor_append(retptr, this.__wbg_ptr);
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
   * The attachment writer supplies the name tree, MIME name and relationship.
   * PDF/A also needs the file date in Params and the catalog's AF array.
   * @param {string} name
   * @param {Uint8Array | number[]} bytes
   * @param {string} mime
   * @param {string} description
   * @param {string} relationship
   * @param {string} date
   */
  attach(name, bytes, mime, description, relationship, date) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      let ptr0,
        len0,
        ptr1,
        len1,
        ptr2,
        len2,
        ptr3,
        len3,
        ptr4,
        len4,
        ptr5,
        len5;
      try {
        ptr0 = passStringToWasm0(
          name,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArray8ToWasm0(bytes, wasm.__wbindgen_export);
        len1 = WASM_VECTOR_LEN;
        ptr2 = passStringToWasm0(
          mime,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len2 = WASM_VECTOR_LEN;
        ptr3 = passStringToWasm0(
          description,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len3 = WASM_VECTOR_LEN;
        ptr4 = passStringToWasm0(
          relationship,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len4 = WASM_VECTOR_LEN;
        ptr5 = passStringToWasm0(
          date,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len5 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr5) {
          wasm.__wbindgen_export3(ptr5, len5 * 1, 1);
        }
        if (ptr4) {
          wasm.__wbindgen_export3(ptr4, len4 * 1, 1);
        }
        if (ptr3) {
          wasm.__wbindgen_export3(ptr3, len3 * 1, 1);
        }
        if (ptr2) {
          wasm.__wbindgen_export3(ptr2, len2 * 1, 1);
        }
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 1, 1);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 1, 1);
        }
        throw e;
      }
      wasm.documenteditor_attach(
        retptr,
        this.__wbg_ptr,
        ptr0,
        len0,
        ptr1,
        len1,
        ptr2,
        len2,
        ptr3,
        len3,
        ptr4,
        len4,
        ptr5,
        len5,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} page
   * @param {Float64Array | number[]} coords
   * @param {number} target
   */
  bundleLink(page, coords, target) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val2 = +page;
      const val3 = +target;
      const ptr0 = passArrayF64ToWasm0(coords, wasm.__wbindgen_export);
      const len0 = WASM_VECTOR_LEN;
      wasm.documenteditor_bundleLink(
        retptr,
        this.__wbg_ptr,
        val2,
        ptr0,
        len0,
        val3,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * Apply native page/Bates labels in physical output order. The PDF page
   * label tree and visible stamp use the very same generated strings.
   * @param {number} start
   * @param {string | null | undefined} prefix
   * @param {number} digits
   * @param {string} font
   * @param {number} size
   * @param {string} position
   * @param {number} margin
   * @returns {string[]}
   */
  bundleNumbers(start, prefix, digits, font, size, position, margin) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val4 = +start;
      const val5 = +digits;
      const val6 = +size;
      const val7 = +margin;
      let ptr0, len0, ptr1, len1, ptr2, len2;
      try {
        ptr0 = isLikeNone(prefix)
          ? 0
          : passStringToWasm0(
              prefix,
              wasm.__wbindgen_export,
              wasm.__wbindgen_export2,
            );
        len0 = WASM_VECTOR_LEN;
        ptr1 = passStringToWasm0(
          font,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len1 = WASM_VECTOR_LEN;
        ptr2 = passStringToWasm0(
          position,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len2 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr2) {
          wasm.__wbindgen_export3(ptr2, len2 * 1, 1);
        }
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 1, 1);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 1, 1);
        }
        throw e;
      }
      wasm.documenteditor_bundleNumbers(
        retptr,
        this.__wbg_ptr,
        val4,
        ptr0,
        len0,
        val5,
        ptr1,
        len1,
        val6,
        ptr2,
        len2,
        val7,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
      if (r3) {
        throw takeFromExternrefTable0(r2);
      }
      var v8 = getArrayJsValueFromWasm0(r0, r1);
      wasm.__wbindgen_export3(r0, r1 * 4, 4);
      return v8;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {string[]} titles
   * @param {Uint32Array | number[]} pages
   * @param {string[]} groups
   */
  bundleOutline(titles, pages, groups) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      let ptr0, len0, ptr1, len1, ptr2, len2;
      try {
        ptr0 = passArrayJsValueToWasm0(titles, wasm.__wbindgen_export);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArray32ToWasm0(pages, wasm.__wbindgen_export);
        len1 = WASM_VECTOR_LEN;
        ptr2 = passArrayJsValueToWasm0(groups, wasm.__wbindgen_export);
        len2 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr2) {
          wasm.__wbindgen_export7(ptr2, len2);
          wasm.__wbindgen_export3(ptr2, len2 * 4, 4);
        }
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 4, 4);
        }
        if (ptr0) {
          wasm.__wbindgen_export7(ptr0, len0);
          wasm.__wbindgen_export3(ptr0, len0 * 4, 4);
        }
        throw e;
      }
      wasm.documenteditor_bundleOutline(
        retptr,
        this.__wbg_ptr,
        ptr0,
        len0,
        ptr1,
        len1,
        ptr2,
        len2,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {number}
   */
  bundlePageCount() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.documenteditor_bundlePageCount(retptr, this.__wbg_ptr);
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
   * Fit a whole front-matter label inside its assigned row, including long titles.
   * @param {number} page
   * @param {Float64Array | number[]} coords
   * @param {string} text
   * @param {number} size
   * @param {boolean} bold
   * @param {boolean} right
   */
  bundleText(page, coords, text, size, bold, right) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val3 = +page;
      const val4 = +size;
      const val5 = +bold;
      const val6 = +right;
      let ptr0, len0, ptr1, len1;
      try {
        ptr0 = passArrayF64ToWasm0(coords, wasm.__wbindgen_export);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passStringToWasm0(
          text,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len1 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 1, 1);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 8, 8);
        }
        throw e;
      }
      wasm.documenteditor_bundleText(
        retptr,
        this.__wbg_ptr,
        val3,
        ptr0,
        len0,
        ptr1,
        len1,
        val4,
        val5,
        val6,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {boolean}
   */
  canAppend() {
    const ret = wasm.documenteditor_canAppend(this.__wbg_ptr);
    return ret !== 0;
  }
  /**
   * @returns {number | undefined}
   */
  certification() {
    const ret = wasm.documenteditor_certification(this.__wbg_ptr);
    return ret === 0xffffff ? undefined : ret;
  }
  /**
   * @param {string} key
   * @param {Uint8Array | number[]} bytes
   */
  evidence(key, bytes) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      let ptr0, len0, ptr1, len1;
      try {
        ptr0 = passStringToWasm0(
          key,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArray8ToWasm0(bytes, wasm.__wbindgen_export);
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
      wasm.documenteditor_evidence(
        retptr,
        this.__wbg_ptr,
        ptr0,
        len0,
        ptr1,
        len1,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {string} title
   * @param {string} lang
   * @param {string} creator
   * @param {string} producer
   * @param {string} date
   * @param {Uint8Array | number[]} xmp
   * @param {Uint8Array | number[]} profile
   * @returns {Uint8Array}
   */
  invoice(title, lang, creator, producer, date, xmp, profile) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      let ptr0,
        len0,
        ptr1,
        len1,
        ptr2,
        len2,
        ptr3,
        len3,
        ptr4,
        len4,
        ptr5,
        len5,
        ptr6,
        len6;
      try {
        ptr0 = passStringToWasm0(
          title,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len0 = WASM_VECTOR_LEN;
        ptr1 = passStringToWasm0(
          lang,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len1 = WASM_VECTOR_LEN;
        ptr2 = passStringToWasm0(
          creator,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len2 = WASM_VECTOR_LEN;
        ptr3 = passStringToWasm0(
          producer,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len3 = WASM_VECTOR_LEN;
        ptr4 = passStringToWasm0(
          date,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len4 = WASM_VECTOR_LEN;
        ptr5 = passArray8ToWasm0(xmp, wasm.__wbindgen_export);
        len5 = WASM_VECTOR_LEN;
        ptr6 = passArray8ToWasm0(profile, wasm.__wbindgen_export);
        len6 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr6) {
          wasm.__wbindgen_export3(ptr6, len6 * 1, 1);
        }
        if (ptr5) {
          wasm.__wbindgen_export3(ptr5, len5 * 1, 1);
        }
        if (ptr4) {
          wasm.__wbindgen_export3(ptr4, len4 * 1, 1);
        }
        if (ptr3) {
          wasm.__wbindgen_export3(ptr3, len3 * 1, 1);
        }
        if (ptr2) {
          wasm.__wbindgen_export3(ptr2, len2 * 1, 1);
        }
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 1, 1);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 1, 1);
        }
        throw e;
      }
      wasm.documenteditor_invoice(
        retptr,
        this.__wbg_ptr,
        ptr0,
        len0,
        ptr1,
        len1,
        ptr2,
        len2,
        ptr3,
        len3,
        ptr4,
        len4,
        ptr5,
        len5,
        ptr6,
        len6,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
      if (r3) {
        throw takeFromExternrefTable0(r2);
      }
      var v8 = getArrayU8FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 1, 1);
      return v8;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * Boxes are normalized to the displayed page, with the origin at top left.
   * @param {number} page
   * @param {string[]} lines
   * @param {Float64Array | number[]} boxes
   */
  layer(page, lines, boxes) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val3 = +page;
      let ptr0, len0, ptr1, len1;
      try {
        ptr0 = passArrayJsValueToWasm0(lines, wasm.__wbindgen_export);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayF64ToWasm0(boxes, wasm.__wbindgen_export);
        len1 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 8, 8);
        }
        if (ptr0) {
          wasm.__wbindgen_export7(ptr0, len0);
          wasm.__wbindgen_export3(ptr0, len0 * 4, 4);
        }
        throw e;
      }
      wasm.documenteditor_layer(
        retptr,
        this.__wbg_ptr,
        val3,
        ptr0,
        len0,
        ptr1,
        len1,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} page
   * @param {Float64Array | number[]} coords
   * @returns {string}
   */
  lineInfo(page, coords) {
    let deferred4_0;
    let deferred4_1;
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val2 = +page;
      const ptr0 = passArrayF64ToWasm0(coords, wasm.__wbindgen_export);
      const len0 = WASM_VECTOR_LEN;
      wasm.documenteditor_lineInfo(retptr, this.__wbg_ptr, val2, ptr0, len0);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
      var ptr3 = r0;
      var len3 = r1;
      if (r3) {
        ptr3 = 0;
        len3 = 0;
        throw takeFromExternrefTable0(r2);
      }
      deferred4_0 = ptr3;
      deferred4_1 = len3;
      return getStringFromWasm0(ptr3, len3);
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
      wasm.__wbindgen_export3(deferred4_0, deferred4_1, 1);
    }
  }
  /**
   * Saved text boxes are in PDF user space. Transform both corners to the
   * displayed crop before handing the rectangles to the annotation writer.
   * @param {number} page
   * @param {string} style
   * @param {Float64Array | number[]} boxes
   * @param {Float64Array | number[]} color
   * @param {string | null} [contents]
   * @param {string | null} [author]
   */
  mark(page, style, boxes, color, contents, author) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val6 = +page;
      let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4;
      try {
        ptr0 = passStringToWasm0(
          style,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayF64ToWasm0(boxes, wasm.__wbindgen_export);
        len1 = WASM_VECTOR_LEN;
        ptr2 = passArrayF64ToWasm0(color, wasm.__wbindgen_export);
        len2 = WASM_VECTOR_LEN;
        ptr3 = isLikeNone(contents)
          ? 0
          : passStringToWasm0(
              contents,
              wasm.__wbindgen_export,
              wasm.__wbindgen_export2,
            );
        len3 = WASM_VECTOR_LEN;
        ptr4 = isLikeNone(author)
          ? 0
          : passStringToWasm0(
              author,
              wasm.__wbindgen_export,
              wasm.__wbindgen_export2,
            );
        len4 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr4) {
          wasm.__wbindgen_export3(ptr4, len4 * 1, 1);
        }
        if (ptr3) {
          wasm.__wbindgen_export3(ptr3, len3 * 1, 1);
        }
        if (ptr2) {
          wasm.__wbindgen_export3(ptr2, len2 * 8, 8);
        }
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 8, 8);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 1, 1);
        }
        throw e;
      }
      wasm.documenteditor_mark(
        retptr,
        this.__wbg_ptr,
        val6,
        ptr0,
        len0,
        ptr1,
        len1,
        ptr2,
        len2,
        ptr3,
        len3,
        ptr4,
        len4,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} page
   * @param {string} id
   * @param {Float64Array | number[]} coords
   */
  moveImage(page, id, coords) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val3 = +page;
      let ptr0, len0, ptr1, len1;
      try {
        ptr0 = passStringToWasm0(
          id,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayF64ToWasm0(coords, wasm.__wbindgen_export);
        len1 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 8, 8);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 1, 1);
        }
        throw e;
      }
      wasm.documenteditor_moveImage(
        retptr,
        this.__wbg_ptr,
        val3,
        ptr0,
        len0,
        ptr1,
        len1,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {boolean}
   */
  needsAppearances() {
    const ret = wasm.documenteditor_needsAppearances(this.__wbg_ptr);
    return ret !== 0;
  }
  /**
   * @param {Uint8Array | number[]} bytes
   * @param {number | null} [pages]
   */
  constructor(bytes, pages) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val2 = +(isLikeNone(pages) ? Number.MAX_SAFE_INTEGER : pages >>> 0);
      const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_export);
      const len0 = WASM_VECTOR_LEN;
      wasm.documenteditor_new(retptr, ptr0, len0, val2);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      if (r2) {
        throw takeFromExternrefTable0(r1);
      }
      this.__wbg_ptr = r0;
      DocumentEditorFinalization.register(this, this.__wbg_ptr, this);
      return this;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} page
   * @returns {string}
   */
  placedImages(page) {
    let deferred2_0;
    let deferred2_1;
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.documenteditor_placedImages(retptr, this.__wbg_ptr, page);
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
  prepareForm() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.documenteditor_prepareForm(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * The caller also checks the raw source for signatures in older revisions.
   * @returns {boolean}
   */
  get protected() {
    const ret = wasm.documenteditor_protected(this.__wbg_ptr);
    return ret !== 0;
  }
  /**
   * @param {number} page
   * @param {string} id
   * @param {string} name
   * @param {Uint8Array | number[]} bytes
   */
  replaceImage(page, id, name, bytes) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val4 = +page;
      let ptr0, len0, ptr1, len1, ptr2, len2;
      try {
        ptr0 = passStringToWasm0(
          id,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len0 = WASM_VECTOR_LEN;
        ptr1 = passStringToWasm0(
          name,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len1 = WASM_VECTOR_LEN;
        ptr2 = passArray8ToWasm0(bytes, wasm.__wbindgen_export);
        len2 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr2) {
          wasm.__wbindgen_export3(ptr2, len2 * 1, 1);
        }
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 1, 1);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 1, 1);
        }
        throw e;
      }
      wasm.documenteditor_replaceImage(
        retptr,
        this.__wbg_ptr,
        val4,
        ptr0,
        len0,
        ptr1,
        len1,
        ptr2,
        len2,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} page
   * @param {Float64Array | number[]} coords
   * @param {string} value
   * @param {number | null} [size]
   * @param {string | null} [face]
   */
  replaceLine(page, coords, value, size, face) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val4 = +page;
      const val5 = +(isLikeNone(size) ? 0 : size);
      let ptr0, len0, ptr1, len1, ptr2, len2;
      try {
        ptr0 = passArrayF64ToWasm0(coords, wasm.__wbindgen_export);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passStringToWasm0(
          value,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len1 = WASM_VECTOR_LEN;
        ptr2 = isLikeNone(face)
          ? 0
          : passStringToWasm0(
              face,
              wasm.__wbindgen_export,
              wasm.__wbindgen_export2,
            );
        len2 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr2) {
          wasm.__wbindgen_export3(ptr2, len2 * 1, 1);
        }
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 1, 1);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 8, 8);
        }
        throw e;
      }
      wasm.documenteditor_replaceLine(
        retptr,
        this.__wbg_ptr,
        val4,
        ptr0,
        len0,
        ptr1,
        len1,
        !isLikeNone(size),
        val5,
        ptr2,
        len2,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {Uint8Array}
   */
  saveBundle() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.documenteditor_saveBundle(retptr, this.__wbg_ptr);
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
   * @returns {Uint8Array}
   */
  save() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.documenteditor_save(retptr, this.__wbg_ptr);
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
   * @param {string} date
   * @returns {Uint8Array}
   */
  scrub(date) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const ptr0 = passStringToWasm0(
        date,
        wasm.__wbindgen_export,
        wasm.__wbindgen_export2,
      );
      const len0 = WASM_VECTOR_LEN;
      wasm.documenteditor_scrub(retptr, this.__wbg_ptr, ptr0, len0);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
      if (r3) {
        throw takeFromExternrefTable0(r2);
      }
      var v2 = getArrayU8FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 1, 1);
      return v2;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {Uint8Array | number[]} id
   */
  signingId(id) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const ptr0 = passArray8ToWasm0(id, wasm.__wbindgen_export);
      const len0 = WASM_VECTOR_LEN;
      wasm.documenteditor_signingId(retptr, this.__wbg_ptr, ptr0, len0);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} index
   * @returns {Float64Array | undefined}
   */
  stampPage(index) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.documenteditor_stampPage(retptr, this.__wbg_ptr, index);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      let v1;
      if (r0 !== 0) {
        v1 = getArrayF64FromWasm0(r0, r1).slice();
        wasm.__wbindgen_export3(r0, r1 * 8, 8);
      }
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
}
if (Symbol.dispose)
  DocumentEditor.prototype[Symbol.dispose] = DocumentEditor.prototype.free;

export class PageEditor {
  static __wrap(ptr) {
    const obj = Object.create(PageEditor.prototype);
    obj.__wbg_ptr = ptr;
    PageEditorFinalization.register(obj, obj.__wbg_ptr, obj);
    return obj;
  }
  __destroy_into_raw() {
    const ptr = this.__wbg_ptr;
    this.__wbg_ptr = 0;
    PageEditorFinalization.unregister(this);
    return ptr;
  }
  free() {
    const ptr = this.__destroy_into_raw();
    wasm.__wbg_pageeditor_free(ptr, 0);
  }
  /**
   * Append an encoded image from the API worker. Placement is page size
   * followed by the six coefficients of the EXIF display transform.
   * @param {number} width
   * @param {number} height
   * @param {boolean} grey
   * @param {boolean} jpeg
   * @param {Uint8Array | number[]} data
   * @param {Uint8Array | number[]} alpha
   * @param {Float64Array | number[]} placement
   */
  imagePage(width, height, grey, jpeg, data, alpha, placement) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val4 = +width;
      const val5 = +height;
      const val6 = +grey;
      const val7 = +jpeg;
      let ptr0, len0, ptr1, len1, ptr2, len2;
      try {
        ptr0 = passArray8ToWasm0(data, wasm.__wbindgen_export);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArray8ToWasm0(alpha, wasm.__wbindgen_export);
        len1 = WASM_VECTOR_LEN;
        ptr2 = passArrayF64ToWasm0(placement, wasm.__wbindgen_export);
        len2 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr2) {
          wasm.__wbindgen_export3(ptr2, len2 * 8, 8);
        }
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 1, 1);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 1, 1);
        }
        throw e;
      }
      wasm.pageeditor_imagePage(
        retptr,
        this.__wbg_ptr,
        val4,
        val5,
        val6,
        val7,
        ptr0,
        len0,
        ptr1,
        len1,
        ptr2,
        len2,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} width
   * @param {number} height
   * @param {boolean} binary
   * @param {Uint8Array | number[]} pixels
   * @returns {number}
   */
  image(width, height, binary, pixels) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val2 = +width;
      const val3 = +height;
      const val4 = +binary;
      const ptr0 = passArray8ToWasm0(pixels, wasm.__wbindgen_export);
      const len0 = WASM_VECTOR_LEN;
      wasm.pageeditor_image(
        retptr,
        this.__wbg_ptr,
        val2,
        val3,
        val4,
        ptr0,
        len0,
      );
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
   * @param {number} source
   * @param {number} page
   * @param {number} rotation
   * @param {Float64Array | number[]} crop
   * @param {number | null | undefined} image
   * @param {Float64Array | number[]} placement
   */
  page(source, page, rotation, crop, image, placement) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val3 = +source;
      const val4 = +page;
      const val5 = +rotation;
      const val6 = +(isLikeNone(image) ? Number.MAX_SAFE_INTEGER : image >>> 0);
      let ptr0, len0, ptr1, len1;
      try {
        ptr0 = passArrayF64ToWasm0(crop, wasm.__wbindgen_export);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayF64ToWasm0(placement, wasm.__wbindgen_export);
        len1 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 8, 8);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 8, 8);
        }
        throw e;
      }
      wasm.pageeditor_page(
        retptr,
        this.__wbg_ptr,
        val3,
        val4,
        val5,
        ptr0,
        len0,
        val6,
        ptr1,
        len1,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {Uint8Array}
   */
  save() {
    try {
      let ptr, retptr;
      try {
        ptr = this.__destroy_into_raw();
        retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      } catch (e) {
        if (ptr) wasm.__wbg_pageeditor_free(ptr, 1);
        throw e;
      }
      wasm.pageeditor_save(retptr, ptr);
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
}
if (Symbol.dispose)
  PageEditor.prototype[Symbol.dispose] = PageEditor.prototype.free;

export class PdfSources {
  __destroy_into_raw() {
    const ptr = this.__wbg_ptr;
    this.__wbg_ptr = 0;
    PdfSourcesFinalization.unregister(this);
    return ptr;
  }
  free() {
    const ptr = this.__destroy_into_raw();
    wasm.__wbg_pdfsources_free(ptr, 0);
  }
  /**
   * Assemble just the visible source pages, keeping the base catalog independent of the inputs.
   * @param {number} front
   * @returns {DocumentEditor}
   */
  bundleDocument(front) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfsources_bundleDocument(retptr, this.__wbg_ptr, front);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      if (r2) {
        throw takeFromExternrefTable0(r1);
      }
      return DocumentEditor.__wrap(r0);
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * Displayed dimensions and inherited rotation for a single-page export.
   * @param {number} source
   * @param {number} page
   * @returns {Float64Array}
   */
  geometry(source, page) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfsources_geometry(retptr, this.__wbg_ptr, source, page);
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
   * Transient model input. Stamp a new page tree, keeping the source untouched.
   * @param {number} source
   * @param {string[]} labels
   * @returns {Uint8Array}
   */
  labelPages(source, labels) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val2 = +source;
      const ptr0 = passArrayJsValueToWasm0(labels, wasm.__wbindgen_export);
      const len0 = WASM_VECTOR_LEN;
      wasm.pdfsources_labelPages(retptr, this.__wbg_ptr, val2, ptr0, len0);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
      if (r3) {
        throw takeFromExternrefTable0(r2);
      }
      var v3 = getArrayU8FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 1, 1);
      return v3;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  constructor() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfsources_new(retptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      if (r2) {
        throw takeFromExternrefTable0(r1);
      }
      this.__wbg_ptr = r0;
      PdfSourcesFinalization.register(this, this.__wbg_ptr, this);
      return this;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {PageEditor}
   */
  output() {
    const ret = wasm.pdfsources_output(this.__wbg_ptr);
    return PageEditor.__wrap(ret);
  }
  /**
   * @param {number} source
   * @returns {number}
   */
  pageCount(source) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.pdfsources_pageCount(retptr, this.__wbg_ptr, source);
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
   * @param {Uint8Array | number[]} bytes
   * @returns {number}
   */
  source(bytes) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_export);
      const len0 = WASM_VECTOR_LEN;
      wasm.pdfsources_source(retptr, this.__wbg_ptr, ptr0, len0);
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
}
if (Symbol.dispose)
  PdfSources.prototype[Symbol.dispose] = PdfSources.prototype.free;

export class PrintInspection {
  __destroy_into_raw() {
    const ptr = this.__wbg_ptr;
    this.__wbg_ptr = 0;
    PrintInspectionFinalization.unregister(this);
    return ptr;
  }
  free() {
    const ptr = this.__destroy_into_raw();
    wasm.__wbg_printinspection_free(ptr, 0);
  }
  /**
   * @returns {Uint8Array | undefined}
   */
  flattened() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.printinspection_flattened(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
      if (r3) {
        throw takeFromExternrefTable0(r2);
      }
      let v1;
      if (r0 !== 0) {
        v1 = getArrayU8FromWasm0(r0, r1).slice();
        wasm.__wbindgen_export3(r0, r1 * 1, 1);
      }
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} index
   * @returns {number}
   */
  imagePixels(index) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.printinspection_imagePixels(retptr, this.__wbg_ptr, index);
      var r0 = getDataViewMemory0().getFloat64(retptr + 8 * 0, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
      if (r3) {
        throw takeFromExternrefTable0(r2);
      }
      return r0;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {Uint8Array | number[]} bytes
   */
  constructor(bytes) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_export);
      const len0 = WASM_VECTOR_LEN;
      wasm.printinspection_new(retptr, ptr0, len0);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      if (r2) {
        throw takeFromExternrefTable0(r1);
      }
      this.__wbg_ptr = r0;
      PrintInspectionFinalization.register(this, this.__wbg_ptr, this);
      return this;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {number}
   */
  get pageCount() {
    const ret = wasm.printinspection_pageCount(this.__wbg_ptr);
    return ret >>> 0;
  }
  /**
   * @param {number} index
   * @returns {PrintedPage}
   */
  page(index) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.printinspection_page(retptr, this.__wbg_ptr, index);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      if (r2) {
        throw takeFromExternrefTable0(r1);
      }
      return PrintedPage.__wrap(r0);
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
}
if (Symbol.dispose)
  PrintInspection.prototype[Symbol.dispose] = PrintInspection.prototype.free;

export class PrintedPage {
  static __wrap(ptr) {
    const obj = Object.create(PrintedPage.prototype);
    obj.__wbg_ptr = ptr;
    PrintedPageFinalization.register(obj, obj.__wbg_ptr, obj);
    return obj;
  }
  __destroy_into_raw() {
    const ptr = this.__wbg_ptr;
    this.__wbg_ptr = 0;
    PrintedPageFinalization.unregister(this);
    return ptr;
  }
  free() {
    const ptr = this.__destroy_into_raw();
    wasm.__wbg_printedpage_free(ptr, 0);
  }
  /**
   * x0, y0, x1, y1 and whether the value is a single selection.
   * @returns {Float64Array}
   */
  get boxes() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_printedpage_boxes(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var v1 = getArrayF64FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 8, 8);
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {boolean}
   */
  get incomplete() {
    const ret = wasm.__wbg_get_printedpage_incomplete(this.__wbg_ptr);
    return ret !== 0;
  }
  /**
   * @returns {string[]}
   */
  get values() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_printedpage_values(retptr, this.__wbg_ptr);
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
   * x0, y0, x1, y1 and whether the value is a single selection.
   * @param {Float64Array | number[]} arg0
   */
  set boxes(arg0) {
    const ptr0 = passArrayF64ToWasm0(arg0, wasm.__wbindgen_export);
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_printedpage_boxes(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * @param {boolean} arg0
   */
  set incomplete(arg0) {
    wasm.__wbg_set_printedpage_incomplete(this.__wbg_ptr, arg0);
  }
  /**
   * @param {string[]} arg0
   */
  set values(arg0) {
    const ptr0 = passArrayJsValueToWasm0(arg0, wasm.__wbindgen_export);
    const len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_printedpage_values(this.__wbg_ptr, ptr0, len0);
  }
}
if (Symbol.dispose)
  PrintedPage.prototype[Symbol.dispose] = PrintedPage.prototype.free;

export class Properties {
  static __wrap(ptr) {
    const obj = Object.create(Properties.prototype);
    obj.__wbg_ptr = ptr;
    PropertiesFinalization.register(obj, obj.__wbg_ptr, obj);
    return obj;
  }
  __destroy_into_raw() {
    const ptr = this.__wbg_ptr;
    this.__wbg_ptr = 0;
    PropertiesFinalization.unregister(this);
    return ptr;
  }
  free() {
    const ptr = this.__destroy_into_raw();
    wasm.__wbg_properties_free(ptr, 0);
  }
  /**
   * @returns {string | undefined}
   */
  get author() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_properties_author(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      let v1;
      if (r0 !== 0) {
        v1 = getStringFromWasm0(r0, r1);
        wasm.__wbindgen_export3(r0, r1 * 1, 1);
      }
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {string | undefined}
   */
  get created() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_properties_created(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      let v1;
      if (r0 !== 0) {
        v1 = getStringFromWasm0(r0, r1);
        wasm.__wbindgen_export3(r0, r1 * 1, 1);
      }
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {string | undefined}
   */
  get creator() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_properties_creator(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      let v1;
      if (r0 !== 0) {
        v1 = getStringFromWasm0(r0, r1);
        wasm.__wbindgen_export3(r0, r1 * 1, 1);
      }
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {string | undefined}
   */
  get keywords() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_properties_keywords(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      let v1;
      if (r0 !== 0) {
        v1 = getStringFromWasm0(r0, r1);
        wasm.__wbindgen_export3(r0, r1 * 1, 1);
      }
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {string | undefined}
   */
  get language() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_properties_language(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      let v1;
      if (r0 !== 0) {
        v1 = getStringFromWasm0(r0, r1);
        wasm.__wbindgen_export3(r0, r1 * 1, 1);
      }
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {string | undefined}
   */
  get modified() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_properties_modified(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      let v1;
      if (r0 !== 0) {
        v1 = getStringFromWasm0(r0, r1);
        wasm.__wbindgen_export3(r0, r1 * 1, 1);
      }
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {number}
   */
  get pages() {
    const ret = wasm.__wbg_get_properties_pages(this.__wbg_ptr);
    return ret >>> 0;
  }
  /**
   * @returns {string | undefined}
   */
  get producer() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_properties_producer(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      let v1;
      if (r0 !== 0) {
        v1 = getStringFromWasm0(r0, r1);
        wasm.__wbindgen_export3(r0, r1 * 1, 1);
      }
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {string | undefined}
   */
  get subject() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_properties_subject(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      let v1;
      if (r0 !== 0) {
        v1 = getStringFromWasm0(r0, r1);
        wasm.__wbindgen_export3(r0, r1 * 1, 1);
      }
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {string | undefined}
   */
  get title() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.__wbg_get_properties_title(retptr, this.__wbg_ptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      let v1;
      if (r0 !== 0) {
        v1 = getStringFromWasm0(r0, r1);
        wasm.__wbindgen_export3(r0, r1 * 1, 1);
      }
      return v1;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {string | null} [arg0]
   */
  set author(arg0) {
    var ptr0 = isLikeNone(arg0)
      ? 0
      : passStringToWasm0(
          arg0,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
    var len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_properties_author(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * @param {string | null} [arg0]
   */
  set created(arg0) {
    var ptr0 = isLikeNone(arg0)
      ? 0
      : passStringToWasm0(
          arg0,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
    var len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_properties_created(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * @param {string | null} [arg0]
   */
  set creator(arg0) {
    var ptr0 = isLikeNone(arg0)
      ? 0
      : passStringToWasm0(
          arg0,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
    var len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_properties_creator(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * @param {string | null} [arg0]
   */
  set keywords(arg0) {
    var ptr0 = isLikeNone(arg0)
      ? 0
      : passStringToWasm0(
          arg0,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
    var len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_properties_keywords(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * @param {string | null} [arg0]
   */
  set language(arg0) {
    var ptr0 = isLikeNone(arg0)
      ? 0
      : passStringToWasm0(
          arg0,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
    var len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_properties_language(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * @param {string | null} [arg0]
   */
  set modified(arg0) {
    var ptr0 = isLikeNone(arg0)
      ? 0
      : passStringToWasm0(
          arg0,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
    var len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_properties_modified(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * @param {number} arg0
   */
  set pages(arg0) {
    wasm.__wbg_set_properties_pages(this.__wbg_ptr, arg0);
  }
  /**
   * @param {string | null} [arg0]
   */
  set producer(arg0) {
    var ptr0 = isLikeNone(arg0)
      ? 0
      : passStringToWasm0(
          arg0,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
    var len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_properties_producer(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * @param {string | null} [arg0]
   */
  set subject(arg0) {
    var ptr0 = isLikeNone(arg0)
      ? 0
      : passStringToWasm0(
          arg0,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
    var len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_properties_subject(this.__wbg_ptr, ptr0, len0);
  }
  /**
   * @param {string | null} [arg0]
   */
  set title(arg0) {
    var ptr0 = isLikeNone(arg0)
      ? 0
      : passStringToWasm0(
          arg0,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
    var len0 = WASM_VECTOR_LEN;
    wasm.__wbg_set_properties_title(this.__wbg_ptr, ptr0, len0);
  }
}
if (Symbol.dispose)
  Properties.prototype[Symbol.dispose] = Properties.prototype.free;

/**
 * Only accepts rendered pixels. The source PDF is never opened by this writer.
 */
export class RasterPdf {
  __destroy_into_raw() {
    const ptr = this.__wbg_ptr;
    this.__wbg_ptr = 0;
    RasterPdfFinalization.unregister(this);
    return ptr;
  }
  free() {
    const ptr = this.__destroy_into_raw();
    wasm.__wbg_rasterpdf_free(ptr, 0);
  }
  /**
   * @param {number} width
   * @param {number} height
   * @param {number} points_w
   * @param {number} points_h
   * @param {Uint8Array | number[]} rgba
   */
  append(width, height, points_w, points_h, rgba) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      const val2 = +width;
      const val3 = +height;
      const val4 = +points_w;
      const val5 = +points_h;
      const ptr0 = passArray8ToWasm0(rgba, wasm.__wbindgen_export);
      const len0 = WASM_VECTOR_LEN;
      wasm.rasterpdf_append(
        retptr,
        this.__wbg_ptr,
        val2,
        val3,
        val4,
        val5,
        ptr0,
        len0,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @returns {Uint8Array}
   */
  finish() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.rasterpdf_finish(retptr, this.__wbg_ptr);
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
  constructor() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.rasterpdf_new(retptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      if (r2) {
        throw takeFromExternrefTable0(r1);
      }
      this.__wbg_ptr = r0;
      RasterPdfFinalization.register(this, this.__wbg_ptr, this);
      return this;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
}
if (Symbol.dispose)
  RasterPdf.prototype[Symbol.dispose] = RasterPdf.prototype.free;

export class SignatureField {
  __destroy_into_raw() {
    const ptr = this.__wbg_ptr;
    this.__wbg_ptr = 0;
    SignatureFieldFinalization.unregister(this);
    return ptr;
  }
  free() {
    const ptr = this.__destroy_into_raw();
    wasm.__wbg_signaturefield_free(ptr, 0);
  }
  /**
   * @param {DocumentEditor} editor
   * @param {string} resource
   * @param {string} name
   * @param {Uint8Array | number[]} file
   * @param {Uint8Array | number[]} cmap
   * @param {Float64Array | number[]} metrics
   * @param {Uint32Array | number[]} widths
   */
  font(editor, resource, name, file, cmap, metrics, widths) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      _assertClass(editor, DocumentEditor);
      let ptr0,
        len0,
        ptr1,
        len1,
        ptr2,
        len2,
        ptr3,
        len3,
        ptr4,
        len4,
        ptr5,
        len5;
      try {
        ptr0 = passStringToWasm0(
          resource,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len0 = WASM_VECTOR_LEN;
        ptr1 = passStringToWasm0(
          name,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len1 = WASM_VECTOR_LEN;
        ptr2 = passArray8ToWasm0(file, wasm.__wbindgen_export);
        len2 = WASM_VECTOR_LEN;
        ptr3 = passArray8ToWasm0(cmap, wasm.__wbindgen_export);
        len3 = WASM_VECTOR_LEN;
        ptr4 = passArrayF64ToWasm0(metrics, wasm.__wbindgen_export);
        len4 = WASM_VECTOR_LEN;
        ptr5 = passArray32ToWasm0(widths, wasm.__wbindgen_export);
        len5 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr5) {
          wasm.__wbindgen_export3(ptr5, len5 * 4, 4);
        }
        if (ptr4) {
          wasm.__wbindgen_export3(ptr4, len4 * 8, 8);
        }
        if (ptr3) {
          wasm.__wbindgen_export3(ptr3, len3 * 1, 1);
        }
        if (ptr2) {
          wasm.__wbindgen_export3(ptr2, len2 * 1, 1);
        }
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 1, 1);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 1, 1);
        }
        throw e;
      }
      wasm.signaturefield_font(
        retptr,
        this.__wbg_ptr,
        editor.__wbg_ptr,
        ptr0,
        len0,
        ptr1,
        len1,
        ptr2,
        len2,
        ptr3,
        len3,
        ptr4,
        len4,
        ptr5,
        len5,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  constructor() {
    const ret = wasm.signaturefield_new();
    this.__wbg_ptr = ret;
    SignatureFieldFinalization.register(this, this.__wbg_ptr, this);
    return this;
  }
  /**
   * @returns {number}
   */
  offset() {
    const ret = wasm.signaturefield_offset(this.__wbg_ptr);
    return ret >>> 0;
  }
  /**
   * @param {DocumentEditor} editor
   * @param {number} capacity
   * @param {string} date
   * @param {string} reason
   * @param {string} location
   * @returns {Uint8Array}
   */
  reserve(editor, capacity, date, reason, location) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      _assertClass(editor, DocumentEditor);
      const val4 = +capacity;
      let ptr0, len0, ptr1, len1, ptr2, len2;
      try {
        ptr0 = passStringToWasm0(
          date,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len0 = WASM_VECTOR_LEN;
        ptr1 = passStringToWasm0(
          reason,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len1 = WASM_VECTOR_LEN;
        ptr2 = passStringToWasm0(
          location,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len2 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr2) {
          wasm.__wbindgen_export3(ptr2, len2 * 1, 1);
        }
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 1, 1);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 1, 1);
        }
        throw e;
      }
      wasm.signaturefield_reserve(
        retptr,
        this.__wbg_ptr,
        editor.__wbg_ptr,
        val4,
        ptr0,
        len0,
        ptr1,
        len1,
        ptr2,
        len2,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
      if (r3) {
        throw takeFromExternrefTable0(r2);
      }
      var v5 = getArrayU8FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 1, 1);
      return v5;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {DocumentEditor} editor
   * @param {number} page
   * @param {Float64Array | number[]} bounds
   * @param {Float64Array | number[]} size
   * @param {Float64Array | number[]} matrix
   * @param {Uint8Array | number[]} commands
   */
  stamp(editor, page, bounds, size, matrix, commands) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      _assertClass(editor, DocumentEditor);
      const val5 = +page;
      let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3;
      try {
        ptr0 = passArrayF64ToWasm0(bounds, wasm.__wbindgen_export);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayF64ToWasm0(size, wasm.__wbindgen_export);
        len1 = WASM_VECTOR_LEN;
        ptr2 = passArrayF64ToWasm0(matrix, wasm.__wbindgen_export);
        len2 = WASM_VECTOR_LEN;
        ptr3 = passArray8ToWasm0(commands, wasm.__wbindgen_export);
        len3 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr3) {
          wasm.__wbindgen_export3(ptr3, len3 * 1, 1);
        }
        if (ptr2) {
          wasm.__wbindgen_export3(ptr2, len2 * 8, 8);
        }
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 8, 8);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 8, 8);
        }
        throw e;
      }
      wasm.signaturefield_stamp(
        retptr,
        this.__wbg_ptr,
        editor.__wbg_ptr,
        val5,
        ptr0,
        len0,
        ptr1,
        len1,
        ptr2,
        len2,
        ptr3,
        len3,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
}
if (Symbol.dispose)
  SignatureField.prototype[Symbol.dispose] = SignatureField.prototype.free;

/**
 * Text and CSV previews use the application's existing shaping and subsetting.
 * Only generated text commands and trusted subset fonts cross this boundary.
 */
export class TextPdf {
  __destroy_into_raw() {
    const ptr = this.__wbg_ptr;
    this.__wbg_ptr = 0;
    TextPdfFinalization.unregister(this);
    return ptr;
  }
  free() {
    const ptr = this.__destroy_into_raw();
    wasm.__wbg_textpdf_free(ptr, 0);
  }
  /**
   * The following pages share one set of subsets until the next run.
   */
  beginRun() {
    wasm.textpdf_beginRun(this.__wbg_ptr);
  }
  /**
   * @param {string} resource
   * @param {string} name
   * @param {Uint8Array | number[]} file
   * @param {Uint8Array | number[]} cmap
   * @param {Float64Array | number[]} metrics
   * @param {Uint32Array | number[]} widths
   */
  font(resource, name, file, cmap, metrics, widths) {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      let ptr0,
        len0,
        ptr1,
        len1,
        ptr2,
        len2,
        ptr3,
        len3,
        ptr4,
        len4,
        ptr5,
        len5;
      try {
        ptr0 = passStringToWasm0(
          resource,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len0 = WASM_VECTOR_LEN;
        ptr1 = passStringToWasm0(
          name,
          wasm.__wbindgen_export,
          wasm.__wbindgen_export2,
        );
        len1 = WASM_VECTOR_LEN;
        ptr2 = passArray8ToWasm0(file, wasm.__wbindgen_export);
        len2 = WASM_VECTOR_LEN;
        ptr3 = passArray8ToWasm0(cmap, wasm.__wbindgen_export);
        len3 = WASM_VECTOR_LEN;
        ptr4 = passArrayF64ToWasm0(metrics, wasm.__wbindgen_export);
        len4 = WASM_VECTOR_LEN;
        ptr5 = passArray32ToWasm0(widths, wasm.__wbindgen_export);
        len5 = WASM_VECTOR_LEN;
      } catch (e) {
        if (ptr5) {
          wasm.__wbindgen_export3(ptr5, len5 * 4, 4);
        }
        if (ptr4) {
          wasm.__wbindgen_export3(ptr4, len4 * 8, 8);
        }
        if (ptr3) {
          wasm.__wbindgen_export3(ptr3, len3 * 1, 1);
        }
        if (ptr2) {
          wasm.__wbindgen_export3(ptr2, len2 * 1, 1);
        }
        if (ptr1) {
          wasm.__wbindgen_export3(ptr1, len1 * 1, 1);
        }
        if (ptr0) {
          wasm.__wbindgen_export3(ptr0, len0 * 1, 1);
        }
        throw e;
      }
      wasm.textpdf_font(
        retptr,
        this.__wbg_ptr,
        ptr0,
        len0,
        ptr1,
        len1,
        ptr2,
        len2,
        ptr3,
        len3,
        ptr4,
        len4,
        ptr5,
        len5,
      );
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      if (r1) {
        throw takeFromExternrefTable0(r0);
      }
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  constructor() {
    try {
      const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      wasm.textpdf_new(retptr);
      var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
      var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
      var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
      if (r2) {
        throw takeFromExternrefTable0(r1);
      }
      this.__wbg_ptr = r0;
      TextPdfFinalization.register(this, this.__wbg_ptr, this);
      return this;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
  /**
   * @param {number} width
   * @param {number} height
   * @param {Uint8Array | number[]} commands
   */
  page(width, height, commands) {
    const val2 = +width;
    const val3 = +height;
    const ptr0 = passArray8ToWasm0(commands, wasm.__wbindgen_export);
    const len0 = WASM_VECTOR_LEN;
    wasm.textpdf_page(this.__wbg_ptr, val2, val3, ptr0, len0);
  }
  /**
   * @returns {Uint8Array}
   */
  save() {
    try {
      let ptr, retptr;
      try {
        ptr = this.__destroy_into_raw();
        retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
      } catch (e) {
        if (ptr) wasm.__wbg_textpdf_free(ptr, 1);
        throw e;
      }
      wasm.textpdf_save(retptr, ptr);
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
}
if (Symbol.dispose) TextPdf.prototype[Symbol.dispose] = TextPdf.prototype.free;

/**
 * Re-read only selected pages using the explicit simple-font encoding.
 * Localize inherited resources so shared fonts and unselected pages are untouched.
 * @param {Uint8Array | number[]} bytes
 * @param {Uint32Array | number[]} pages
 * @returns {Uint8Array | undefined}
 */
export function encodedCopy(bytes, pages) {
  try {
    const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
    let ptr0, len0, ptr1, len1;
    try {
      ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_export);
      len0 = WASM_VECTOR_LEN;
      ptr1 = passArray32ToWasm0(pages, wasm.__wbindgen_export);
      len1 = WASM_VECTOR_LEN;
    } catch (e) {
      if (ptr1) {
        wasm.__wbindgen_export3(ptr1, len1 * 4, 4);
      }
      if (ptr0) {
        wasm.__wbindgen_export3(ptr0, len0 * 1, 1);
      }
      throw e;
    }
    wasm.encodedCopy(retptr, ptr0, len0, ptr1, len1);
    var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
    var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
    var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
    var r3 = getDataViewMemory0().getInt32(retptr + 4 * 3, true);
    if (r3) {
      throw takeFromExternrefTable0(r2);
    }
    let v3;
    if (r0 !== 0) {
      v3 = getArrayU8FromWasm0(r0, r1).slice();
      wasm.__wbindgen_export3(r0, r1 * 1, 1);
    }
    return v3;
  } finally {
    wasm.__wbindgen_add_to_stack_pointer(16);
  }
}

export function init_editor_fonts() {
  wasm.init_editor_fonts();
}

/**
 * @param {Uint8Array | number[]} bytes
 * @param {boolean} bold
 * @param {boolean} italic
 */
export function installContentFont(bytes, bold, italic) {
  try {
    const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
    const val2 = +bold;
    const val3 = +italic;
    const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_export);
    const len0 = WASM_VECTOR_LEN;
    wasm.installContentFont(retptr, ptr0, len0, val2, val3);
    var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
    var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
    if (r1) {
      throw takeFromExternrefTable0(r0);
    }
  } finally {
    wasm.__wbindgen_add_to_stack_pointer(16);
  }
}

/**
 * @param {Uint8Array | number[]} bytes
 * @returns {Properties}
 */
export function properties(bytes) {
  try {
    const retptr = wasm.__wbindgen_add_to_stack_pointer(-16) >>> 0;
    const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_export);
    const len0 = WASM_VECTOR_LEN;
    wasm.properties(retptr, ptr0, len0);
    var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
    var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
    var r2 = getDataViewMemory0().getInt32(retptr + 4 * 2, true);
    if (r2) {
      throw takeFromExternrefTable0(r1);
    }
    return Properties.__wrap(r0);
  } finally {
    wasm.__wbindgen_add_to_stack_pointer(16);
  }
}
function __wbg_get_imports() {
  const import0 = {
    __proto__: null,
    __wbg___wbindgen_rethrow_d953c34c2e20677f: function (arg0) {
      throw arg0;
    },
    __wbg___wbindgen_string_get_7ce8eee7fd327545: function (arg0, arg1) {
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
    __wbg___wbindgen_throw_4c88d8bf264fd984: function (arg0, arg1) {
      throw new Error(getStringFromWasm0(arg0, arg1));
    },
    __wbg_getRandomValues_2dd18d196cda08aa: function () {
      return handleError(function (arg0, arg1) {
        globalThis.crypto.getRandomValues(getArrayU8FromWasm0(arg0, arg1));
      }, arguments);
    },
    __wbg_now_463ac581d2fc7ea3: function () {
      const ret = Date.now();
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
    "./content_bg.js": import0,
  };
}

const DocumentEditorFinalization =
  typeof FinalizationRegistry === "undefined"
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry((ptr) => wasm.__wbg_documenteditor_free(ptr, 1));
const PageEditorFinalization =
  typeof FinalizationRegistry === "undefined"
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry((ptr) => wasm.__wbg_pageeditor_free(ptr, 1));
const PdfSourcesFinalization =
  typeof FinalizationRegistry === "undefined"
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry((ptr) => wasm.__wbg_pdfsources_free(ptr, 1));
const PrintInspectionFinalization =
  typeof FinalizationRegistry === "undefined"
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry((ptr) =>
        wasm.__wbg_printinspection_free(ptr, 1),
      );
const PrintedPageFinalization =
  typeof FinalizationRegistry === "undefined"
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry((ptr) => wasm.__wbg_printedpage_free(ptr, 1));
const PropertiesFinalization =
  typeof FinalizationRegistry === "undefined"
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry((ptr) => wasm.__wbg_properties_free(ptr, 1));
const RasterPdfFinalization =
  typeof FinalizationRegistry === "undefined"
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry((ptr) => wasm.__wbg_rasterpdf_free(ptr, 1));
const SignatureFieldFinalization =
  typeof FinalizationRegistry === "undefined"
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry((ptr) => wasm.__wbg_signaturefield_free(ptr, 1));
const TextPdfFinalization =
  typeof FinalizationRegistry === "undefined"
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry((ptr) => wasm.__wbg_textpdf_free(ptr, 1));

function addToExternrefTable0(obj) {
  const idx = wasm.__wbindgen_export5();
  wasm.__wbindgen_externrefs.set(idx, obj);
  return idx;
}

function _assertClass(instance, klass) {
  if (!(instance instanceof klass)) {
    throw new Error(`expected instance of ${klass.name}`);
  }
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
  wasm.__wbindgen_export7(ptr, len);
  return result;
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

function handleError(f, args) {
  try {
    return f.apply(this, args);
  } catch (e) {
    const idx = addToExternrefTable0(e);
    wasm.__wbindgen_export4(idx);
  }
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

function passArrayF64ToWasm0(arg, malloc) {
  const ptr = malloc(arg.length * 8, 8) >>> 0;
  getFloat64ArrayMemory0().set(arg, ptr / 8);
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
  wasm.__wbindgen_export6(idx);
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
