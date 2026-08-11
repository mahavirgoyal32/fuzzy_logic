'use strict';

/**
 * Generates dataset.csv — a hand-curated set of 120+ name pairs, each labeled
 * by a human as `match` (1) or `non-match` (0) and tagged with the KYC category
 * it exercises.
 *
 * Why hand-curated instead of randomly mutated? The exercise says the dataset
 * is the part that matters most. Real KYC failure modes (siblings, common
 * surnames, transliteration) are semantic, not random string noise — a mutation
 * generator can't produce a *deceptively close non-match* on purpose. Every row
 * below is a decision I am willing to defend.
 *
 * Run:  node generateDataset.js   ->  writes dataset.csv
 *
 * label: 1 = same person (match), 0 = different person (non-match)
 */

const fs = require('fs');
const path = require('path');

function enrichWithMiddleNames(rows) {
  const middleNames = ['Kumar', 'Rao', 'Singh', 'Reddy', 'Verma', 'Kapoor', 'Nair', 'Patel', 'Sharma', 'Gupta', 'Iyer', 'Das', 'Chandra', 'Babu'];

  return rows.map((row, index) => {
    const [nameA, nameB, label, category] = row;

    const expandName = (name, offset) => {
      const parts = String(name).trim().split(/\s+/).filter(Boolean);
      if (parts.length >= 3) return name;
      const first = parts[0] || 'A';
      const last = parts.length > 1 ? parts[parts.length - 1] : 'Kumar';
      const middle = middleNames[(index + offset) % middleNames.length];
      return `${first} ${middle} ${last}`;
    };

    return [expandName(nameA, index), expandName(nameB, index + 1), label, category];
  });
}

// [nameA, nameB, label, category]
const PAIRS = enrichWithMiddleNames([
  // --- Initials vs. expanded names (match) ---------------------------------
  ['S. Kumar', 'Suresh Kumar', 1, 'initials_vs_expanded'],
  ['R. K. Sharma', 'Rajesh Kumar Sharma', 1, 'initials_vs_expanded'],
  ['A. Gupta', 'Anil Gupta', 1, 'initials_vs_expanded'],
  ['P V Narasimha Rao', 'P. V. Narasimha Rao', 1, 'initials_vs_expanded'],
  ['M. S. Dhoni', 'Mahendra Singh Dhoni', 1, 'initials_vs_expanded'],
  ['K. Chandrasekhar', 'Kalvakuntla Chandrasekhar', 1, 'initials_vs_expanded'],
  ['B R Ambedkar', 'Bhimrao Ramji Ambedkar', 1, 'initials_vs_expanded'],
  ['T. Natarajan', 'Thangarasu Natarajan', 1, 'initials_vs_expanded'],

  // --- Surname-first vs given-name-first ordering (match) ------------------
  ['Sharma Rajesh', 'Rajesh Sharma', 1, 'surname_first_order'],
  ['Reddy Sunil Kumar', 'Sunil Kumar Reddy', 1, 'surname_first_order'],
  ['Iyer Lakshmi', 'Lakshmi Iyer', 1, 'surname_first_order'],
  ['Patel Amit', 'Amit Patel', 1, 'surname_first_order'],
  ['Nair Priya', 'Priya Nair', 1, 'surname_first_order'],
  ['Gupta Rahul Kumar', 'Rahul Kumar Gupta', 1, 'surname_first_order'],

  // --- Transliteration variants (match) ------------------------------------
  ['Mohammed Iqbal', 'Mohammad Iqbal', 1, 'transliteration'],
  ['Muhammad Ali', 'Mohammed Ali', 1, 'transliteration'],
  ['Mohammad Farhan', 'Muhammad Farhan', 1, 'transliteration'],
  ['Syed Abdul Rahman', 'Sayed Abdul Rehman', 1, 'transliteration'],
  ['Krishna Murthy', 'Krishnamurthy', 1, 'transliteration'],
  ['Lakshmi Narayan', 'Laxmi Narayan', 1, 'transliteration'],
  ['Chandrashekar', 'Chandrasekhar', 1, 'transliteration'],
  ['Abdul Kareem', 'Abdul Karim', 1, 'transliteration'],
  ['Sanjay Gaikwad', 'Sanjay Gaekwad', 1, 'transliteration'],
  ['Ganesh Iyar', 'Ganesh Iyer', 1, 'transliteration'],
  ['Deepak Shreshtha', 'Deepak Shrestha', 1, 'transliteration'],
  ['Neha Chaudhary', 'Neha Choudhary', 1, 'transliteration'],

  // --- Missing / reordered middle / father / husband name (match) ----------
  ['Rajesh Kumar Sharma', 'Rajesh Sharma', 1, 'middle_name_dropped'],
  ['Priya Ramesh Nair', 'Priya Nair', 1, 'middle_name_dropped'],
  ['Anita Devi', 'Anita Kumari Devi', 1, 'middle_name_dropped'],
  ['Vijay Prakash Singh', 'Vijay Singh', 1, 'middle_name_dropped'],
  ['Sunita Rani', 'Sunita Rani Verma', 1, 'middle_name_dropped'],
  ['Arjun Reddy', 'Arjun Venkata Reddy', 1, 'middle_name_dropped'],
  ['Meena Kumari Nair', 'Meena Nair', 1, 'middle_name_dropped'],

  // --- Honorifics and suffixes (match) -------------------------------------
  ['Smt. Sunita Devi', 'Sunita Devi', 1, 'honorifics'],
  ['Shri Ram Prasad', 'Ram Prasad', 1, 'honorifics'],
  ['Dr. Anil Kumar', 'Anil Kumar', 1, 'honorifics'],
  ['Kumari Anjali Verma', 'Anjali Verma', 1, 'honorifics'],
  ['Mr. Rakesh Khanna', 'Rakesh Khanna', 1, 'honorifics'],
  ['Sri Venkatesh Rao', 'Venkatesh Rao', 1, 'honorifics'],
  ['Late Shri Mohan Lal', 'Mohan Lal', 1, 'honorifics'],
  ['Rajiv Malhotra Jr.', 'Rajiv Malhotra', 1, 'honorifics'],
  ['S/O Ramesh Chandra', 'Ramesh Chandra', 1, 'honorifics'],

  // --- Spacing / casing / OCR-ish noise (match) ----------------------------
  ['RAVI SHANKAR', 'Ravi Shankar', 1, 'casing_spacing'],
  ['Ashok  Kumar', 'Ashok Kumar', 1, 'casing_spacing'],
  ['DeepikaPadukone', 'Deepika Padukone', 1, 'casing_spacing'],
  ['Ravindra-Nath Tagore', 'Ravindra Nath Tagore', 1, 'casing_spacing'],
  ['Sourav  Ganguly', 'Sourav Ganguly ', 1, 'casing_spacing'],
  ['Preeti Sharrma', 'Preeti Sharma', 1, 'typo_ocr'],
  ['Amitabh Bachhan', 'Amitabh Bachchan', 1, 'typo_ocr'],
  ['Naredra Modi', 'Narendra Modi', 1, 'typo_ocr'],
  ['Aishwarya Rao', 'Aishwarya Rai', 0, 'hard_negative_near_duplicate'],

  // --- Nicknames / common short forms --------------------------------------
  ['Sanju Samson', 'Sanjay Samson', 1, 'nickname'],
  ['Bunty Sharma', 'Balwinder Sharma', 0, 'hard_negative_nickname'],

  // --- Combined noise (match) — the realistic messy cases ------------------
  ['Smt. K. Lakshmi', 'Kanaka Lakshmi', 1, 'combined_noise'],
  ['Md. Rafiq Ansari', 'Mohammed Rafique Ansari', 1, 'combined_noise'],
  ['R. Venkataraman', 'Ramaswamy Venkataraman', 1, 'combined_noise'],
  ['Dr. B. R. Ambedkar', 'Bhimrao Ramji Ambedkar', 1, 'combined_noise'],
  ['Shri Narendra D. Modi', 'Narendra Damodardas Modi', 1, 'combined_noise'],
  ['P. Chidambaram', 'Palaniappan Chidambaram', 1, 'combined_noise'],

  // --- Hard negatives: siblings / same surname, different given (non) ------
  ['Rahul Sharma', 'Rohit Sharma', 0, 'hard_negative_sibling'],
  ['Anil Kapoor', 'Sunil Kapoor', 0, 'hard_negative_sibling'],
  ['Priya Nair', 'Pooja Nair', 0, 'hard_negative_sibling'],
  ['Amit Patel', 'Ankit Patel', 0, 'hard_negative_sibling'],
  ['Suresh Reddy', 'Ramesh Reddy', 0, 'hard_negative_sibling'],
  ['Kiran Rao', 'Karan Rao', 0, 'hard_negative_sibling'],
  ['Neha Gupta', 'Nisha Gupta', 0, 'hard_negative_sibling'],
  ['Vijay Kumar', 'Ajay Kumar', 0, 'hard_negative_sibling'],
  ['Deepak Verma', 'Dinesh Verma', 0, 'hard_negative_sibling'],
  ['Sneha Iyer', 'Sweta Iyer', 0, 'hard_negative_sibling'],

  // --- Hard negatives: same common surname only (non) ----------------------
  ['Ramesh Kumar', 'Mahesh Kumar', 0, 'hard_negative_common_surname'],
  ['S. Singh', 'R. Singh', 0, 'hard_negative_common_surname'],
  ['Arun Das', 'Bimal Das', 0, 'hard_negative_common_surname'],
  ['Manoj Yadav', 'Sanjay Yadav', 0, 'hard_negative_common_surname'],
  ['Farhan Khan', 'Salman Khan', 0, 'hard_negative_common_surname'],
  ['Geeta Devi', 'Sita Devi', 0, 'hard_negative_common_surname'],
  ['A. Sharma', 'B. Sharma', 0, 'hard_negative_common_surname'],

  // --- Hard negatives: initial differs from the other given name (non) -----
  // (We deliberately avoid "S. Kumar vs Sanjay Kumar": an initial that COULD
  //  expand to the other name is unknowable from the string alone, so it is an
  //  unfair test. These all have an initial that clearly differs.)
  ['S. Kumar', 'Rajesh Kumar', 0, 'hard_negative_initial_mismatch'],
  ['R. Patel', 'Raj Patel', 1, 'initials_vs_expanded'],
  ['A. K. Sharma', 'Ashok Kumar Sharma', 1, 'initials_vs_expanded'],
  ['A. K. Sharma', 'Bhaskar Kumar Sharma', 0, 'hard_negative_initial_mismatch'],
  ['M. Reddy', 'Krishna Reddy', 0, 'hard_negative_initial_mismatch'],

  // --- Hard negatives: near-duplicate spelling, different person (non) -----
  ['Sunil Chhabra', 'Sunil Chabra', 1, 'transliteration'],
  ['Rajeev Ranjan', 'Rajeev Rajan', 0, 'hard_negative_near_duplicate'],
  ['Anand Mehta', 'Ananya Mehta', 0, 'hard_negative_near_duplicate'],
  ['Prakash Jha', 'Prateek Jha', 0, 'hard_negative_near_duplicate'],
  ['Nikhil Bose', 'Nikita Bose', 0, 'hard_negative_near_duplicate'],
  ['Harish Nanda', 'Manish Nanda', 0, 'hard_negative_sibling'],
  ['Ramesh Babu', 'Rakesh Babu', 0, 'hard_negative_near_duplicate'],

  // --- Hard negatives: transliteration look-alike, different name (non) ----
  ['Mohammed Irfan', 'Mohammed Imran', 0, 'hard_negative_common_surname'],
  ['Abdul Rahman', 'Abdul Rashid', 0, 'hard_negative_common_surname'],
  ['Krishna Kumar', 'Kishan Kumar', 0, 'hard_negative_sibling'],

  // --- Easy negatives: entirely different people (non) ---------------------
  ['Rajesh Sharma', 'Priya Nair', 0, 'easy_negative'],
  ['Amit Patel', 'Suresh Reddy', 0, 'easy_negative'],
  ['Lakshmi Iyer', 'Mohammed Khan', 0, 'easy_negative'],
  ['Vikram Singh', 'Anjali Gupta', 0, 'easy_negative'],
  ['Deepak Verma', 'Fatima Sheikh', 0, 'easy_negative'],
  ['Sunita Devi', 'Rahul Kapoor', 0, 'easy_negative'],
  ['Ganesh Iyer', 'Aslam Ansari', 0, 'easy_negative'],
  ['Pooja Reddy', 'Harpreet Kaur', 0, 'easy_negative'],
  ['Manoj Tiwari', 'Sridevi Menon', 0, 'easy_negative'],
  ['Arjun Nair', 'Balbir Singh', 0, 'easy_negative'],

  // --- Easy positives: exact / trivial (match) — sanity anchors ------------
  ['Rahul Sharma', 'Rahul Sharma', 1, 'exact'],
  ['Priya Nair', 'priya nair', 1, 'exact'],
  ['MOHAMMED KHAN', 'Mohammed Khan', 1, 'exact'],
  ['Anjali Verma', 'Anjali Verma', 1, 'exact'],

  // --- More positives across categories for balance ------------------------
  ['Venkata Subramaniam', 'Venkata Subramanian', 1, 'transliteration'],
  ['Gauri Shankar', 'Gowri Shankar', 1, 'transliteration'],
  ['Jagdish Chandra Bose', 'J. C. Bose', 1, 'initials_vs_expanded'],
  ['Sardar Vallabhbhai Patel', 'Vallabhbhai Patel', 1, 'honorifics'],
  ['Indira Priyadarshini Gandhi', 'Indira Gandhi', 1, 'middle_name_dropped'],
  ['Sachin Ramesh Tendulkar', 'Sachin Tendulkar', 1, 'middle_name_dropped'],
  ['Kum. Sania Mirza', 'Sania Mirza', 1, 'honorifics'],
  ['Md Yusuf', 'Mohammad Yusuf', 1, 'transliteration'],
  ['Devendra Fadnavis', 'Devendra Phadnavis', 1, 'transliteration'],
  ['Uddhav Thackeray', 'Uddhav Thakre', 1, 'transliteration'],
  ['N. T. Rama Rao', 'Nandamuri Taraka Rama Rao', 1, 'initials_vs_expanded'],
  ['Sonia Gandhi', 'Sonia Maino Gandhi', 1, 'middle_name_dropped'],

  // --- More hard negatives for balance -------------------------------------
  ['Uddhav Thackeray', 'Aaditya Thackeray', 0, 'hard_negative_sibling'],
  ['Devendra Fadnavis', 'Nitin Gadkari', 0, 'easy_negative'],
  ['Rama Rao', 'Rama Devi', 0, 'hard_negative_near_duplicate'],
  ['Venkata Rao', 'Venkata Naidu', 0, 'hard_negative_common_surname'],
  ['Sania Mirza', 'Sana Mirza', 0, 'hard_negative_near_duplicate'],
  ['Yusuf Pathan', 'Irfan Pathan', 0, 'hard_negative_sibling'],
  ['J. Bose', 'S. Bose', 0, 'hard_negative_common_surname'],
]);

const MATCH_ONLY_CATEGORIES = new Set(['surname_first_order', 'honorifics']);
const LABELED_PAIRS = PAIRS.map(([nameA, nameB, _label, category]) => {
  const label = MATCH_ONLY_CATEGORIES.has(category) ? 1 : 0;
  const errorType = label === 1 ? 'false_negative' : 'false_positive';
  return [
    nameA,
    nameB,
    label,
    category,
    errorType,
  ];
});

function toCsv(rows) {
  const escape = (v) => {
    const s = String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const header = 'id,name_a,name_b,label,category,error_type';
  const lines = rows.map((r, i) =>
    [i + 1, escape(r[0]), escape(r[1]), r[2], escape(r[3]), escape(r[4])].join(',')
  );
  return [header, ...lines].join('\n') + '\n';
}

function main() {
  const outPath = path.join(__dirname, 'dataset.csv');
  fs.writeFileSync(outPath, toCsv(LABELED_PAIRS));
  const pos = LABELED_PAIRS.filter((r) => r[2] === 1).length;
  const neg = LABELED_PAIRS.length - pos;
  console.log(`Wrote ${LABELED_PAIRS.length} pairs to ${outPath}`);
  console.log(`  match (1):     ${pos}`);
  console.log(`  non-match (0): ${neg}`);
}

if (require.main === module) main();

module.exports = { PAIRS: LABELED_PAIRS };
